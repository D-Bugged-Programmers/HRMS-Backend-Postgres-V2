// Purpose: Exposes the payroll run lifecycle — draft, calculate, adjust, verify/approve/lock/pay/unlock — plus payslip PDF download.
// Responsibilities: Validates DTOs, streams payslip PDFs via raw @Res(), and delegates all logic to PayrollService/PayslipPdfService.
// Important: Reads self/dept-scope inline in the service (EMPLOYEE/MANAGER own-only); every write is ADMIN/HR.
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  Put,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PayrollRunStatus, Role, User } from '@prisma/client';
import { PayrollService } from './payroll.service';
import { PayslipPdfService } from './payslip-pdf.service';
import { PrivacyAuditService } from '../privacy/privacy-audit.service';
import { auditSensitive } from '../common/sensitive-audit';
import { DeleteMonthPayrollDto } from './dto/delete-month-payroll.dto';
import { DeletePayrollDto } from './dto/delete-payroll.dto';
import { DraftPayrollDto } from './dto/draft-payroll.dto';
import { AttendanceGapsQueryDto } from './dto/attendance-gaps-query.dto';
import { StructurePreviewDto } from './dto/structure-preview.dto';
import { SalaryUploadDto } from './dto/salary-upload.dto';
import { SalaryStructureUploadService } from './salary-structure-upload.service';
import { CalculatePayrollDto } from './dto/calculate-payroll.dto';
import { QueryPayrollDto } from './dto/query-payroll.dto';
import { AdjustPayrollDto, PreviewAdjustPayrollDto } from './dto/adjust-payroll.dto';
import { BulkTransitionPayrollDto } from './dto/bulk-transition-payroll.dto';
import { BulkUnlockPayrollDto } from './dto/bulk-unlock-payroll.dto';
import { UnlockPayrollDto } from './dto/unlock-payroll.dto';
import { PublishPayrollDto } from './dto/publish-payroll.dto';
import { HoldPayrollDto } from './dto/hold-payroll.dto';
import { CreateSupplementaryPayrollDto } from './dto/create-supplementary-payroll.dto';
import { ArrearLinePreviewDto, SaveArrearLinesDto } from './dto/arrear-lines.dto';
import { ArrearsPreviewDto, CreateArrearsDto } from './dto/arrears.dto';
import { BulkChangePaidDateDto, ChangePaidDateDto, ImportPaymentsDto, RecordPaymentDto } from './dto/payment.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { EXPENSIVE_OP_THROTTLE_LIMIT } from '../common/throttle.constants';

type Caller = Omit<User, 'password'>;

const FINALIZED_STATUSES: PayrollRunStatus[] = [
  PayrollRunStatus.APPROVED,
  PayrollRunStatus.LOCKED,
  PayrollRunStatus.PAID,
];

@ApiTags('payroll')
@ApiBearerAuth('access-token')
@Controller('payroll')
export class PayrollController {
  constructor(
    private readonly payrollService: PayrollService,
    private readonly payslipPdfService: PayslipPdfService,
    private readonly privacyAudit: PrivacyAuditService,
    private readonly salaryStructureUpload: SalaryStructureUploadService,
  ) {}

  // No @Roles() — any authenticated caller, self/dept-scoped inline in
  // the service (EMPLOYEE and MANAGER forced to their own payslips; HR/ADMIN org-wide).
  @Get()
  findAll(@Query() query: QueryPayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.findAll(query, caller, caller.organizationId);
  }

  // Registered before ':id' so Nest doesn't try to match "history" as a
  // route param — same reason as Holidays' bulk-import and LeaveTypes'
  // eligible/me routes.
  @Get('history')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  history(@Query() query: QueryPayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.getHistory(query, caller, caller.organizationId);
  }

  // Registered before ':id' for the same reason as 'history' above.
  @Get('attendance-gaps')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  attendanceGaps(
    @Query() query: AttendanceGapsQueryDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.getAttendanceGaps(
      query.month,
      query.year,
      caller.organizationId,
    );
  }

  // "Which regime saves more": the year's tax under both regimes. Own figures for anyone; HR/Admin may pass employeeId.
  // Registered before ':id' like the other fixed paths.
  @Get('regime-comparison')
  regimeComparison(
    @Query('financialYear') financialYear: string | undefined,
    @Query('employeeId') employeeId: string | undefined,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.compareRegimes(
      employeeId,
      financialYear,
      caller,
      caller.organizationId,
    );
  }

  // What the employer pays on top of each employee's pay every month - the part of the CTC that the pay lines do not
  // show. Registered before ':id' like the other fixed paths.
  @Get('employer-cost')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  employerCost(
    @Query('employeeId') employeeId: string | undefined,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.employerCost(
      caller.organizationId,
      employeeId || undefined,
    );
  }

  // The company's share for each salary revision. HR and Admin may ask for anyone; everyone else gets their own.
  @Get('employer-cost/history')
  employerCostHistory(
    @Query('employeeId') employeeId: string | undefined,
    @CurrentUser() caller: Caller,
  ) {
    const others = caller.role === Role.ADMIN || caller.role === Role.HR;
    return this.payrollService.employerCostByRevision(
      caller.organizationId,
      (others && employeeId) || caller.id,
    );
  }

  // The same for the caller's own structure - any authenticated employee, since it is their own CTC.
  @Get('employer-cost/me')
  async employerCostMine(@CurrentUser() caller: Caller) {
    const [mine] = await this.payrollService.employerCost(
      caller.organizationId,
      caller.id,
    );
    // The total and the lines it is made of (PF, ESI, NPS, ...), so an app can name what the company pays.
    // Also the employee's own PF and ESI (deducted from their pay), so their salary structure can show both sides.
    const employeeLines = mine?.employeeLines ?? [];
    return {
      employerMonthly: mine?.employerMonthly ?? 0,
      lines: mine?.lines ?? [],
      employeeMonthly: employeeLines.reduce((s, l) => s + l.amount, 0),
      employeeLines,
      // PF / ESI the company has on that are nil for the caller: shown as "Not applicable".
      notApplicableLines: mine?.notApplicableLines ?? [],
    };
  }

  // The checklist before running a month: missing salary structures, bank details, unmarked attendance, joiners and
  // leavers. Registered before ':id' like the other fixed paths.
  @Get('readiness')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  readiness(
    @Query() query: AttendanceGapsQueryDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.getReadiness(
      query.month,
      query.year,
      caller.organizationId,
    );
  }

  // The bank file for a month: locked, un-held payslips with account details, plus who was left out and why.
  // Registered before ':id' like the other fixed paths.
  @Get('bank-advice')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bankAdvice(
    @Query() query: AttendanceGapsQueryDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.bankAdvice(
      query.month,
      query.year,
      caller.organizationId,
    );
  }

  // Every finalized payslip of a month as one PDF (ADMIN/HR). Registered before ':id' like the other fixed paths. The
  // Excel version of this download is the existing Salary Register report.
  @Get('payslips/bulk')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  async downloadAllPayslips(
    @Query() query: AttendanceGapsQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const { buffer, filename, count, skipped } =
      await this.payslipPdfService.buildBulkPayslipsPdf(
        query.month,
        query.year,
        caller.organizationId,
      );
    auditSensitive(this.privacyAudit, caller, {
      action: 'PAYSLIPS_BULK_DOWNLOADED',
      category: 'PAYSLIP',
      entity: 'PayrollRun',
      meta: { month: query.month, year: query.year, count, skipped },
    });
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Payslip-Count': String(count),
      'X-Payslip-Skipped': String(skipped),
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Payslip-Count, X-Payslip-Skipped',
    });
    res.send(buffer);
  }

  // The latest month whose payroll is done (all runs locked or paid): the Payroll screen opens on the month after it.
  // Declared before ':id' so it is not read as a payroll run id.
  @Get('last-completed')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  lastCompleted(@CurrentUser() caller: Caller) {
    return this.payrollService.lastCompletedPeriod(caller.organizationId);
  }

  // The months whose payslip exists but is not final yet (calculated / verified / approved) - month and year only, no
  // amounts - so the app can say "being finalised" instead of leaving the employee guessing. Own months only; any
  // authenticated caller. Registered before ':id' so it is not read as a payslip id.
  @Get('pending-mine')
  pendingMine(@CurrentUser() caller: Caller) {
    return this.payrollService.pendingPayslipMonths(
      caller,
      caller.organizationId,
    );
  }

  // No @Roles() — self/dept/org scoping all enforced inline in the
  // service: EMPLOYEE and MANAGER 403 on anyone else's payslip,
  // ADMIN/HR unrestricted.
  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.findOne(id, caller, caller.organizationId);
  }

  // Self-scoped for EMPLOYEE (findOne already 403s otherwise); blocked
  // unless the run has passed approval, matching the original release's
  // downloadPayslipPdf exactly.
  @Get(':id/pdf')
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  async downloadPdf(
    @Param('id') id: string,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const run = await this.payrollService.findOne(
      id,
      caller,
      caller.organizationId,
    );
    if (!FINALIZED_STATUSES.includes(run.status)) {
      throw new BadRequestException('This payslip is not finalized yet.');
    }
    const { buffer, filename } =
      await this.payslipPdfService.buildPayslipPdfBuffer(
        id,
        caller.organizationId,
      );
    auditSensitive(this.privacyAudit, caller, {
      action: 'PAYSLIP_DOWNLOADED',
      category: 'PAYSLIP',
      targetUserId: run.employeeId,
      entity: 'PayrollRun',
      entityId: id,
    });
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });
    res.send(buffer);
  }

  // The figures a run was finalised with before each correction (ADMIN/HR).
  @Get(':id/revisions')
  @Roles(Role.ADMIN, Role.HR)
  revisions(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.listRevisions(id, caller.organizationId);
  }

  @Get(':id/revisions/:revision')
  @Roles(Role.ADMIN, Role.HR)
  revision(
    @Param('id') id: string,
    @Param('revision', ParseIntPipe) revision: number,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.getRevision(id, revision, caller.organizationId);
  }

  // The payslip as it was issued in that earlier version of the run.
  @Get(':id/revisions/:revision/pdf')
  @Roles(Role.ADMIN, Role.HR)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  async revisionPdf(
    @Param('id') id: string,
    @Param('revision', ParseIntPipe) revision: number,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const { buffer, filename } =
      await this.payslipPdfService.buildRevisionPayslipPdfBuffer(
        id,
        revision,
        caller.organizationId,
      );
    auditSensitive(this.privacyAudit, caller, {
      action: 'PAYSLIP_DOWNLOADED',
      category: 'PAYSLIP',
      entity: 'PayrollRunRevision',
      entityId: `${id}#${revision}`,
    });
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });
    res.send(buffer);
  }

  // The salary-structure builder: from a package (annual CTC or monthly gross) the breakup that follows the Labour Codes,
  // with HRA by where the employee is hired and the schemes that apply to their type. Nothing is saved.
  @Post('structure-preview')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  structurePreview(
    @Body() dto: StructurePreviewDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.previewStructure(dto, caller.organizationId);
  }

  // Many employees' salary structures from one sheet (annual CTC / monthly gross / component amounts per row). `dryRun: true` checks and
  // calculates every row and saves nothing; without it the rows are saved through the same per-employee save as the Salary tab.
  @Post('salary-upload')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  salaryUpload(@Body() dto: SalaryUploadDto, @CurrentUser() caller: Caller) {
    return this.salaryStructureUpload.process(dto, { id: caller.id, role: caller.role }, caller.organizationId);
  }

  @Post('draft')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  draft(@Body() dto: DraftPayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.draft(dto, caller, caller.organizationId);
  }

  @Post('calculate')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  calculate(@Body() dto: CalculatePayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.calculate(dto, caller, caller.organizationId);
  }

  @Post('supplementary')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  createSupplementary(
    @Body() dto: CreateSupplementaryPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.createSupplementary(
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Get('integrity/lock-effects')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  lockEffectsPending(@CurrentUser() caller: Caller) {
    return this.payrollService.lockEffectsPending(caller.organizationId);
  }

  @Post(':id/reapply-lock-effects')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  reapplyLockEffects(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.reapplyLockEffects(
      id,
      caller,
      caller.organizationId,
    );
  }

  @Post('payments/import')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  importPayments(
    @Body() dto: ImportPaymentsDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.importPayments(
      dto,
      caller,
      caller.organizationId,
    );
  }

  // The same correction for several payslips at once.
  @Post('bulk-paid-date')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkChangePaidDate(@Body() dto: BulkChangePaidDateDto, @CurrentUser() caller: Caller) {
    return this.payrollService.bulkChangePaidDate(dto, caller, caller.organizationId);
  }

  // Corrects the date a paid payslip shows as "Paid on".
  @Patch(':id/paid-date')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  changePaidDate(
    @Param('id') id: string,
    @Body() dto: ChangePaidDateDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.changePaidDate(id, dto, caller, caller.organizationId);
  }

  @Patch(':id/payment')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  recordPayment(
    @Param('id') id: string,
    @Body() dto: RecordPaymentDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.recordPayment(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  // Arrears added on one month's payroll (Edit Payroll): work out, read, save.
  @Post(':id/arrear-lines/preview')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  previewArrearLines(
    @Param('id') id: string,
    @Body() dto: ArrearLinePreviewDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.previewArrearLines(id, dto, caller, caller.organizationId);
  }

  @Get(':id/arrear-lines')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  arrearLines(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.arrearLinesFor(id, caller.organizationId);
  }

  @Put(':id/arrear-lines')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  saveArrearLines(
    @Param('id') id: string,
    @Body() dto: SaveArrearLinesDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.saveArrearLines(id, dto, caller, caller.organizationId);
  }

  @Post('arrears/preview')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  previewArrears(
    @Body() dto: ArrearsPreviewDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.previewArrears(dto, caller.organizationId);
  }

  @Post('arrears')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  createArrears(@Body() dto: CreateArrearsDto, @CurrentUser() caller: Caller) {
    return this.payrollService.createArrears(
      dto,
      caller,
      caller.organizationId,
    );
  }

  // Delete a not-yet-locked payroll run (or, with delete-month, every such run of a month) so it can be run again.
  @Post('delete-month')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  removeMonth(@Body() dto: DeleteMonthPayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.removeMonthRuns(dto.month, dto.year, caller, caller.organizationId, dto.remark);
  }

  @Delete(':id')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  removeRun(@Param('id') id: string, @Body() dto: DeletePayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.removeRun(id, caller, caller.organizationId, dto.remark);
  }

  @Delete('supplementary/:id')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  removeSupplementary(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.removeSupplementary(
      id,
      caller,
      caller.organizationId,
    );
  }

  @Post(':id/adjust-preview')
  @HttpCode(200)
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  previewAdjust(
    @Param('id') id: string,
    @Body() dto: PreviewAdjustPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.previewAdjust(id, dto, caller, caller.organizationId);
  }

  @Patch(':id')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  adjust(
    @Param('id') id: string,
    @Body() dto: AdjustPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.adjust(id, dto, caller, caller.organizationId);
  }

  @Post('bulk-transition')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  bulkTransition(
    @Body() dto: BulkTransitionPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.bulkTransition(
      dto,
      caller,
      caller.organizationId,
    );
  }

  // Unlock several locked or paid runs at once with one reason. Each is unlocked exactly as the single unlock would be (a paid
  // run needs an Admin, a loan repayment that cannot be reversed blocks that run); one failing never stops the others.
  @Post('bulk-unlock')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  bulkUnlock(
    @Body() dto: BulkUnlockPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.bulkUnlock(dto, caller, caller.organizationId);
  }

  // Mark paid runs unpaid (back to Locked), Admin only; each is refused or done on its own.
  @Post('bulk-mark-unpaid')
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  bulkMarkUnpaid(
    @Body() dto: BulkUnlockPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.bulkMarkUnpaid(dto, caller, caller.organizationId);
  }

  @Post(':id/mark-unpaid')
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  markUnpaid(
    @Param('id') id: string,
    @Body() dto: UnlockPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.markUnpaid(id, dto, caller, caller.organizationId);
  }

  // Show (or hide again) locked or paid payslips to their employees.
  @Post('publish')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  @Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
  publish(@Body() dto: PublishPayrollDto, @CurrentUser() caller: Caller) {
    return this.payrollService.publish(dto, caller, caller.organizationId);
  }

  @Post(':id/verify')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  verify(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.verify(id, caller, caller.organizationId);
  }

  @Post(':id/approve')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  approve(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.approve(id, caller, caller.organizationId);
  }

  @Post(':id/lock')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  lock(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.lock(id, caller, caller.organizationId);
  }

  @Post(':id/pay')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  pay(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.pay(id, caller, caller.organizationId);
  }

  @Post(':id/hold')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  hold(
    @Param('id') id: string,
    @Body() dto: HoldPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.holdSalary(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Post(':id/release-hold')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  releaseHold(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.payrollService.releaseHold(id, caller, caller.organizationId);
  }

  // The original release's PAYROLL_UNLOCK_ROLES (hr_admin, payroll_manager,
  // administrator) collapses to the same [ADMIN, HR] set as every other
  // payroll-workflow action here.
  @Post(':id/unlock')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  unlock(
    @Param('id') id: string,
    @Body() dto: UnlockPayrollDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.payrollService.unlock(id, dto, caller, caller.organizationId);
  }
}
