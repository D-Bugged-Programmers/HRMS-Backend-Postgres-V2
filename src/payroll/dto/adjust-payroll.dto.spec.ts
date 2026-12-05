import { createValidationPipe } from '../../common/validation-pipe';
import { AdjustPayrollDto } from './adjust-payroll.dto';

// The edit screen sends a payroll's own lines back, including what calculate() stamped on them.
describe('AdjustPayrollDto', () => {
  it('accepts a loan EMI line as calculate() saved it', async () => {
    const body = { reason: 'Corrected PT', deductions: [{ code: 'LOAN_EMI', name: 'Loan EMI', amount: 500, sourceIds: ['loan-1'] }], earnings: [{ code: 'BASIC', name: 'Basic', amount: 1000, taxable: true, note: 'n', cycleKey: '2026-11' }] };
    await expect(createValidationPipe().transform(body, { type: 'body', metatype: AdjustPayrollDto })).resolves.toMatchObject(body);
  });
});
