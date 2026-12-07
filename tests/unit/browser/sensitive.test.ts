import { hasSecretWord, isEditableField, isSensitiveField, isTextEntryField, type FieldAttributes } from '@/browser/sensitive';
import { pageRun } from '@/browser/snapshot';

/** Fields covering every rule: type, autocomplete, name/id words, payment patterns, and look-alikes that are not secrets. */
const FIELDS: Array<FieldAttributes & { label: string }> = [
  { label: 'pw', tag: 'INPUT', type: 'password' },
  { label: 'otp-ac', tag: 'INPUT', type: 'text', autocomplete: 'one-time-code' },
  { label: 'cc-ac', tag: 'INPUT', type: 'text', autocomplete: 'cc-number' },
  { label: 'cur-pw-ac', tag: 'INPUT', type: 'text', autocomplete: 'current-password' },
  { label: 'pin-name', tag: 'INPUT', type: 'text', name: 'userPin' },
  { label: 'otp-id', tag: 'INPUT', type: 'text', id: 'otp_code' },
  { label: 'cvv', tag: 'INPUT', type: 'text', name: 'cvv' },
  { label: 'card', tag: 'INPUT', type: 'text', name: 'cardNumber' },
  { label: 'iban', tag: 'INPUT', type: 'text', id: 'iban' },
  { label: 'passwordConfirm', tag: 'INPUT', type: 'text', name: 'passwordConfirm' },
  { label: 'area-secret', tag: 'TEXTAREA', name: 'mfa' },
  { label: 'shipping', tag: 'INPUT', type: 'text', name: 'shipping' },
  { label: 'spinner', tag: 'INPUT', type: 'text', id: 'spinner' },
  { label: 'email', tag: 'INPUT', type: 'email', autocomplete: 'email' },
  { label: 'notes', tag: 'TEXTAREA', name: 'notes' },
  { label: 'passenger', tag: 'INPUT', type: 'text', name: 'passenger' },
];

function html(field: FieldAttributes & { label: string }): string {
  const attrs = [
    field.type ? `type="${field.type}"` : '',
    field.autocomplete ? `autocomplete="${field.autocomplete}"` : '',
    field.name ? `name="${field.name}"` : '',
    field.id ? `id="${field.id}"` : '',
    `aria-label="${field.label}"`,
  ].join(' ');
  return field.tag === 'TEXTAREA' ? `<textarea ${attrs}>value-${field.label}</textarea>` : `<input ${attrs} value="value-${field.label}">`;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__deweeBrowserControl;
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sensitive field rule', () => {
  it('matches the page script, field by field', () => {
    document.body.innerHTML = FIELDS.map(html).join('\n');
    const response = pageRun({ op: 'snapshot', origins: [location.origin], generation: 1, maxChars: 20_000 });
    if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
    for (const field of FIELDS) {
      const line = response.text.split('\n').find((l) => l.includes(`"${field.label}"`));
      expect(line, field.label).toBeDefined();
      expect(line?.includes('value=[redacted]'), field.label).toBe(isSensitiveField(field));
    }
    // The rule really splits both ways in this list.
    expect(FIELDS.filter((f) => isSensitiveField(f)).length).toBe(11);
  });

  it('knows the Vietnamese words for passwords, codes, cards and identity numbers, with and without accents', () => {
    const secret = ['mat_khau', 'matkhau', 'matKhau', 'mat-khau', 'nhap_mat_khau_moi', 'Mật khẩu', 'MẬT KHẨU', 'mật khẩu', 'cccd', 'so_cccd', 'soCccd', 'cmnd', 'Số CMND', 'so_the', 'soThe', 'sothe', 'Số thẻ', 'ma_otp', 'maOtp', 'Mã OTP', 'ma_xac_thuc', 'Mã xác thực', 'ma_xac_nhan', 'Mã xác nhận', 'ma_pin', 'Mã PIN', 'ma_bao_mat', 'Mã bảo mật', 'can_cuoc', 'Căn cước công dân'];
    for (const word of secret) expect(hasSecretWord(word), word).toBe(true);
    // The decomposed spelling of an accented word reads the same.
    expect(hasSecretWord('Mật khẩu'.normalize('NFD'))).toBe(true);
    const plain = ['so the next step', 'theme', 'matka', 'format_khau', 'ho_ten', 'dia_chi', 'so_dien_thoai', 'Họ và tên', 'Ghi chú', 'summary', 'macro', 'cmndx', 'accccd'];
    for (const word of plain) expect(hasSecretWord(word), word).toBe(false);
  });

  it('redacts Vietnamese secret fields in the page script like any other', () => {
    document.body.innerHTML = `
      <input name="mat_khau" type="text" aria-label="f1" value="bi-mat-1">
      <input id="soCccd" aria-label="f2" value="079123456789">
      <input name="ma_otp" aria-label="f3" value="492817">
      <div contenteditable="true" aria-label="Số thẻ">4111 1111 1111 1111</div>
      <input name="ho_ten" aria-label="f4" value="Nguyen Van A">`;
    const response = pageRun({ op: 'snapshot', origins: [location.origin], generation: 1, maxChars: 20_000 });
    if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
    for (const secret of ['bi-mat-1', '079123456789', '492817', '4111']) expect(response.text).not.toContain(secret);
    expect(response.text.split('value=[redacted]')).toHaveLength(5);
    expect(response.text).toContain('value="Nguyen Van A"');
  });

  it('reads what names a field only for an editable element that is not a form control', () => {
    const hints = ['Card number'];
    expect(isSensitiveField({ tag: 'DIV', contenteditable: 'true', hints })).toBe(true);
    expect(isSensitiveField({ tag: 'DIV', contenteditable: 'plaintext-only', hints })).toBe(true);
    expect(isSensitiveField({ tag: 'SPAN', role: 'textbox', hints })).toBe(true);
    expect(isSensitiveField({ tag: 'DIV', role: 'Combobox listbox', hints: ['otp'] })).toBe(true);
    // Not editable, or switched off: its text is page content.
    expect(isSensitiveField({ tag: 'DIV', hints })).toBe(false);
    expect(isSensitiveField({ tag: 'DIV', contenteditable: 'false', hints })).toBe(false);
    expect(isSensitiveField({ tag: 'DIV', role: 'button', hints })).toBe(false);
    // Form controls keep the rule they had: type, autocomplete, name and id.
    expect(isSensitiveField({ tag: 'INPUT', type: 'text', hints })).toBe(false);
    expect(isSensitiveField({ tag: 'TEXTAREA', role: 'textbox', hints })).toBe(false);
    // Each hint is matched on its own.
    expect(isSensitiveField({ tag: 'DIV', contenteditable: '', hints: ['Card', 'Number'] })).toBe(false);
    expect(isSensitiveField({ tag: 'DIV', contenteditable: '', hints: ['Message', 'Add a comment', 'Search'] })).toBe(false);
    expect(isTextEntryField({ tag: 'DIV', contenteditable: '' })).toBe(true);
    expect(isTextEntryField({ tag: 'DIV', role: 'searchbox' })).toBe(true);
    expect(isTextEntryField({ tag: 'DIV', role: 'slider' })).toBe(false);
    expect(isTextEntryField({ tag: 'INPUT', contenteditable: '' })).toBe(false);
  });

  it('knows which fields take typed text', () => {
    expect(isEditableField({ tag: 'INPUT', type: 'email' })).toBe(true);
    expect(isEditableField({ tag: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isEditableField({ tag: 'INPUT', type: 'text', readonly: true })).toBe(false);
    expect(isEditableField({ tag: 'TEXTAREA' })).toBe(true);
    expect(isEditableField({ tag: 'DIV', contenteditable: '' })).toBe(true);
    expect(isEditableField({ tag: 'DIV', contenteditable: 'false' })).toBe(false);
    expect(isEditableField({ tag: 'DIV', contenteditable: null })).toBe(false);
  });
});
