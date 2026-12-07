/**
 * Dewee Cloud relay ticket: a short-lived key from the Cloud BFF for the `connect` frame. It lives
 * only in this worker's memory, is forgotten the moment it is sent, and a fresh one is fetched
 * before every socket and shortly before the current one expires. It is always asked for the
 * workspace and person the session was started for, one request at a time.
 */
import { isApiError } from '@/api/errors';
import type { RelayTicket } from '@/api/schemas';
import { cloudRelayApi } from '../cloud-relay';
import { RelayError, type RelayTransport } from '../transport';
import type { SessionContext } from './context';

/** Cloud: fetch a fresh relay ticket this long before the current one expires. */
export const TICKET_RENEW_MARGIN_MS = 60_000;
/** Cloud: a running command may delay the ticket renewal until this long before expiry. */
const TICKET_LAST_CALL_MS = 10_000;
const TICKET_BUSY_RETRY_MS = 5_000;
/** Never renew sooner than this after a ticket arrived (clock skew, very short tickets), nor retry a failed renewal sooner. */
export const TICKET_MIN_RENEW_MS = 30_000;
/** A ticket that claims to last longer than this is not a relay ticket (the BFF issues minutes). */
export const TICKET_MAX_LIFETIME_MS = 24 * 60 * 60_000;

/** What a retried ticket 404 is reported as: the workspace is there, its runtime did not answer. */
const RUNTIME_UNAVAILABLE = 'runtime_unavailable';

/** A failed ticket request as a transport error: fatal when only a new credential or an admin can fix it. */
function ticketError(error: unknown): RelayError {
  if (isApiError(error)) {
    if (['browser_disabled', 'admin_required', 'browser_scope_required', 'workspace_required', 'membership_suspended'].includes(error.code)) return new RelayError(error.code, error.message, true);
    if (error.status === 401) return new RelayError('unauthenticated', error.message, true);
    // The ticket also needs permission to chat in the workspace.
    if (error.status === 403) return new RelayError('browser_forbidden', error.message, true);
    // 404 (see `CloudTicket.notFound`), 503 `runtime_unavailable` (no public relay URL yet), 429,
    // network errors: retried with backoff.
    return new RelayError(error.code, error.message);
  }
  return new RelayError('internal', 'The relay ticket could not be fetched');
}

export class CloudTicket {
  /** The relay ticket fetched for the next `connect`, cleared as soon as the key is sent. Memory only. */
  private ticket: { key: string; wsUrl: string } | null = null;
  private expiresAt: number | null = null;
  /** Local time at which to renew, measured from when the ticket arrived. */
  private renewAt: number | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  /** Moves when the renewal is scheduled again or cancelled: a renewal that began earlier must not act. */
  private renewSeq = 0;
  /** The ticket request in flight, shared by a reconnect and a renewal so the BFF sees one at a time. */
  private minting: Promise<RelayTicket> | null = null;

  constructor(private readonly s: SessionContext) {}

  /** Where the next socket connects: the URL that came with the ticket. */
  wsUrl(): string {
    return this.ticket?.wsUrl ?? '';
  }

  /** One request at a time, for the workspace and person this session was started for. */
  private mint(profileId: string): Promise<RelayTicket> {
    if (this.minting) return this.minting;
    const task: Promise<RelayTicket> = (this.s.deps.cloud ?? cloudRelayApi).ticket(profileId, this.s.workspaceId, this.s.userId).finally(() => {
      if (this.minting === task) this.minting = null;
    });
    this.minting = task;
    return task;
  }

  /** A fresh relay ticket before every socket. Kept in memory only, for the `connect` frame. */
  async fetch(profileId: string, epoch: number): Promise<void> {
    // A renewal already fetched the next ticket. One that waited past its own renewal time (the
    // socket could not open for that long) may have expired: the Gateway would refuse it for good.
    if (this.ticket && this.renewAt !== null && this.s.now() < this.renewAt) return;
    this.ticket = null;
    let ticket: RelayTicket;
    try {
      ticket = await this.mint(profileId);
    } catch (error) {
      const failure = isApiError(error) && error.status === 404 ? await this.notFound(profileId) : ticketError(error);
      if (epoch !== this.s.epoch) throw new RelayError('cancelled', 'The profile changed');
      throw failure;
    }
    if (epoch !== this.s.epoch) throw new RelayError('cancelled', 'The profile changed');
    this.store(ticket);
  }

  /**
   * A ticket 404 does not say why: the BFF answers `not_found` both when the person is no longer a
   * member and when the workspace's runtime is missing (not provisioned yet, or it has no relay key
   * route). Only the person's own workspace list tells them apart. Asking again cannot help once the
   * workspace is gone from it; anything else, a list that could not be read included, is retried.
   */
  private async notFound(profileId: string): Promise<RelayError> {
    const message = 'The workspace runtime did not answer';
    try {
      const member = await (this.s.deps.cloud ?? cloudRelayApi).isMember(profileId, this.s.workspaceId, this.s.userId);
      return member ? new RelayError(RUNTIME_UNAVAILABLE, message) : new RelayError('workspace_unavailable', 'The workspace is not in the list any more', true);
    } catch (error) {
      // A sign-in that ended or changed hands is reported as such; any other failed read says nothing.
      if (isApiError(error) && (error.status === 401 || error.code === 'identity_changed')) return ticketError(error);
      return new RelayError(RUNTIME_UNAVAILABLE, message);
    }
  }

  /**
   * Keeps a ticket for the next `connect`. The renewal time is measured from receipt on the local
   * clock: the remaining lifetime as the server states it, minus the margin, but never less than half
   * of it or `TICKET_MIN_RENEW_MS`, so clock skew or a very short ticket cannot cause a reconnect loop.
   */
  private store(ticket: RelayTicket): void {
    const now = this.s.now();
    const expiresAt = Date.parse(ticket.expires_at);
    if (!(expiresAt - now <= TICKET_MAX_LIFETIME_MS)) throw new RelayError('invalid_response', 'The relay ticket has an unexpected lifetime');
    const lifetime = Math.max(0, expiresAt - now);
    this.ticket = { key: ticket.key, wsUrl: ticket.ws_url };
    this.expiresAt = expiresAt;
    this.renewAt = now + Math.max(TICKET_MIN_RENEW_MS, lifetime / 2, lifetime - TICKET_RENEW_MARGIN_MS);
  }

  /** The ticket key, once: it is forgotten as soon as it goes into the `connect` frame. */
  takeKey(): string {
    const key = this.ticket?.key;
    this.ticket = null;
    if (!key) throw new RelayError('internal', 'No relay ticket');
    return key;
  }

  /** Reconnect with a fresh ticket shortly before the current one expires. */
  scheduleRenew(transport: RelayTransport): void {
    this.cancelRenew();
    if (this.s.kind !== 'cloud' || this.renewAt === null) return;
    const seq = this.renewSeq;
    const delay = Math.max(TICKET_MIN_RENEW_MS, this.renewAt - this.s.now());
    this.renewTimer = setTimeout(() => void this.renew(transport, seq), delay);
  }

  /** The socket dropped: the reconnect fetches its own ticket, so a renewal must not also replace it. */
  cancelRenew(): void {
    this.clearRenewTimer();
    this.renewSeq += 1;
  }

  /**
   * Fetches the next ticket first and reconnects only with one that expires later than the current
   * key; a failed or stale answer keeps the current socket and tries again after `TICKET_MIN_RENEW_MS`.
   */
  private async renew(transport: RelayTransport, seq: number): Promise<void> {
    this.renewTimer = null;
    const profileId = this.s.profileId;
    const current = () => seq === this.renewSeq && this.s.relay.transport === transport;
    if (!current() || !profileId) return;
    const retry = (ms: number) => {
      if (current()) this.renewTimer = setTimeout(() => void this.renew(transport, seq), ms);
    };
    // A reconnect cancels running commands: let one finish first while the key still has time left.
    if (this.s.runner.size > 0 && this.expiresAt !== null && this.s.now() < this.expiresAt - TICKET_LAST_CALL_MS) {
      retry(TICKET_BUSY_RETRY_MS);
      return;
    }
    const previous = this.expiresAt;
    let ticket: RelayTicket;
    try {
      ticket = await this.mint(profileId);
    } catch {
      retry(TICKET_MIN_RENEW_MS);
      return;
    }
    if (!current()) return;
    if (previous !== null && !(Date.parse(ticket.expires_at) > previous)) {
      retry(TICKET_MIN_RENEW_MS);
      return;
    }
    try {
      this.store(ticket);
    } catch {
      retry(TICKET_MIN_RENEW_MS);
      return;
    }
    transport.renew();
  }

  private clearRenewTimer(): void {
    if (this.renewTimer !== null) clearTimeout(this.renewTimer);
    this.renewTimer = null;
  }

  /** Forgets the ticket and stops renewing (the session stopped). */
  reset(): void {
    this.cancelRenew();
    this.minting = null;
    this.ticket = null;
    this.expiresAt = null;
    this.renewAt = null;
  }
}
