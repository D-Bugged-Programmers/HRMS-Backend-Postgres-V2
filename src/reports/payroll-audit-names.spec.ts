import { PayrollReportsService } from './payroll-reports.service';

const RUN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';

describe('payroll audit trail', () => {
  it('names the employee behind a payroll run or an employee ID', async () => {
    const log = (targetId: string, details: object) => ({ targetId, details, action: 'X', createdAt: new Date(), actor: null });
    const prisma = {
      organization: { findFirst: async () => null },
      auditLog: { findMany: async () => [log(RUN, {}), log('abc', { employeeId: USER })] },
      user: { findMany: async () => [{ id: USER, name: 'Asha', employeeId: 'E2' }] },
      payrollRun: { findMany: async () => [{ id: RUN, employee: { name: 'Ravi', employeeId: 'E1' } }] },
    };
    const service = Object.assign(Object.create(PayrollReportsService.prototype), { scopedPrisma: prisma }) as PayrollReportsService;

    const { rows } = await service.payrollAuditReport({}, 'org');

    expect(rows.map((r) => r.employee)).toEqual(['Ravi (E1)', 'Asha (E2)']);
    expect(rows[1].details).toBe('{"employee":"Asha (E2)"}');
  });
});
