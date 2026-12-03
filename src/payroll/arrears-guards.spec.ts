// Arrears: a salary revision month cannot be paid twice.
import { AttendanceStatus } from '@prisma/client';
import { att, fixed, makeEngine, makeWorld } from './testing/engine-harness';

afterEach(() => jest.useRealTimers());

const entry = { type: 'REVISION', month: 8, year: 2026, amount: 100, pf: 0, pfEmployer: 0, pfCharges: 0, esi: 0, esiEmployer: 0 };

it('refuses the same salary revision month added twice', async () => {
  const world = makeWorld({
    overrides: [fixed('BASIC', 14000)],
    attendance: [att('2026-09-01', AttendanceStatus.PRESENT)],
    runs: [{ id: 'r9', employeeId: 'emp-1', month: 9, year: 2026, runSequence: 0, isFinalSettlement: false, status: 'CALCULATED', arrearsDetail: null }],
  });
  const { service } = makeEngine(world, '2026-10-10');
  await expect(
    service.saveArrearLines('r9', { entries: [entry, entry], reason: 'testing' } as never, { id: 'admin', role: 'ADMIN' } as never, 'org-1'),
  ).rejects.toThrow('added twice');
});
