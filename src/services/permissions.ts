// Same shape as quickPOS: checked in the service layer, never only in routes.
import { AppError } from '../store/db.ts';
import type { Actor, Role } from './ctx.ts';

const CASHIER = ['catalog.read', 'stock.read', 'bill.write', 'bill.read', 'exchange.write', 'shift.use'] as const;
const MANAGER = [...CASHIER, 'catalog.write', 'stock.write', 'discount.over_limit', 'bill.cancel', 'creditnote.create',
  'bill.reprint', 'report.read', 'label.print'] as const;
const OWNER = [...MANAGER, 'settings.write', 'user.manage', 'audit.read', 'backup.run'] as const;

const MATRIX: Record<Role, ReadonlySet<string>> = {
  cashier: new Set(CASHIER),
  manager: new Set(MANAGER),
  owner: new Set(OWNER),
};

export type Permission = (typeof OWNER)[number];

export function can(role: Role, perm: Permission): boolean {
  return MATRIX[role].has(perm);
}
export function assertPerm(actor: Actor, perm: Permission): void {
  if (!can(actor.role, perm)) throw new AppError('FORBIDDEN', `Your role (${actor.role}) is not allowed to do this (${perm}).`, 403, { permission: perm });
}
