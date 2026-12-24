import type { SupportTicket } from '../shared/types';

/** Echte Serverzeilen tragen Ciphertext/IV, lokale und alte Zeilen ggf. encrypted(_payload). */
export function isEncryptedSupportTicket(ticket: Partial<SupportTicket> | null | undefined): boolean {
  if (!ticket) return false;
  return !!(ticket.encrypted || ticket.encrypted_payload || ticket.ciphertext || ticket.iv);
}
