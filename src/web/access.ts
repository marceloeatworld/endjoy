import { createContext } from 'react';

import type { Access } from '../shared/protocol.ts';

// What this connection may do: 'computer' on the computer endjoy runs on, else
// the level the computer gave this device.
export type ClientAccess = Access | 'computer';

export const AccessContext = createContext<ClientAccess>('computer');

// Whether this connection may answer agents' permission requests, pick
// permission modes and open the project's tools.
export function mayApprove(access: ClientAccess): boolean {
  return access === 'computer' || access === 'full';
}
