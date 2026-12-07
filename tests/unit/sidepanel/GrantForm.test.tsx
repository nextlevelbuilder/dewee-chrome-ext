import { fireEvent, render, screen } from '@testing-library/react';
import { GrantForm } from '@/sidepanel/browser/GrantForm';

const agents = [{ id: '11111111-1111-4111-8111-111111111111', key: 'helper', name: 'Helper' }];

function renderForm() {
  render(<GrantForm agents={agents as never} call={vi.fn()} />);
  return screen.getByLabelText(/Sites, one per line/);
}

describe('GrantForm', () => {
  it('shows the exact origin an international site will be allowed as, next to what was typed', () => {
    const sites = renderForm();
    fireEvent.change(sites, { target: { value: 'https://bücher.example\nhttps://shop.example.com' } });
    const notes = screen.getAllByRole('listitem');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent).toBe('https://bücher.example will be allowed as https://xn--bcher-kva.example');
    // The note is part of the field's description, so it is read with the field.
    expect(sites.getAttribute('aria-describedby')?.split(' ')).toContain(notes[0]!.parentElement!.id);
  });

  it('adds no note when every site is allowed as typed or is refused', () => {
    const sites = renderForm();
    fireEvent.change(sites, { target: { value: 'https://shop.example.com\nhttps://bücher.example/pfad' } });
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });
});
