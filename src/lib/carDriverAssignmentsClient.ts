import { supabase } from './supabase';
import type { TranslationKey } from '../i18n';

/**
 * A car's drivers are replaced by one RPC, never by a delete and an insert from
 * the browser: the two requests were not atomic, and a failed insert left the
 * car with no driver at all (set_car_driver_assignments, 20261214120000).
 */
export type CarDriverAssignmentResult =
  | { ok: true }
  | { ok: false; reason: string };

export async function setCarDriverAssignments(
  carId: string,
  driverIds: string[],
): Promise<CarDriverAssignmentResult> {
  const { data, error } = await supabase.rpc('set_car_driver_assignments', {
    p_car_id: carId,
    p_driver_ids: driverIds,
  });
  if (error) return { ok: false, reason: 'request_failed' };
  const answer = (data ?? {}) as { success?: unknown; reason?: unknown };
  if (answer.success === true) return { ok: true };
  return { ok: false, reason: typeof answer.reason === 'string' ? answer.reason : 'unknown' };
}

/** The dictionary key that says why a driver assignment was refused. */
export function assignmentFailureKey(reason: string): TranslationKey {
  if (reason === 'too_many_drivers') return 'fleet.maxTwoDrivers';
  if (reason === 'not_authorized') return 'common.writeRefused';
  return 'fleet.driverAssignmentFailed';
}
