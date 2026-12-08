// Purpose: Exposes fixed payroll reports (salary register, bank transfer, income tax, PF, ESI, PT, CTC, Form16, audit) as file exports.
// Responsibilities: Validates each query DTO and delegates report generation/export to PayrollReportsService.
// Important: Entire controller is gated to ADMIN/HR and throttled as an expensive operation.
import { RequiresStatutory, StatutoryEnabledGuard } from '../statutory-config/statutory-enabled.guard';
import {
  Controller,
  Get,
  Inject,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ExportAuditInterceptor } from '../common/sensitive-audit';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role, User } from '@prisma/client';
import { PayrollReportsService } from './payroll-reports.service';
import { EXPENSIVE_OP_THROTTLE_LIMIT } from '../common/throttle.constants';
import { sendReportBranded } from './report-branding';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import {
  PayrollAuditReportQueryDto,
  PayrollReportQueryDto,
  SalaryStructuresReportQueryDto,
} from './dto/report-queries.dto';
import { SalaryStructurePdfService } from '../employee-salary-components/salary-structure-pdf.service';
import { Form16ReportQueryDto } from './dto/form16-report-query.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

type Caller = Omit<User, 'password'>;

// A downloaded file should say which period it covers (the web app renames files itself, other API users do not).
function named<T extends { filename: string }>(
  report: T,
  query: { month?: number; year?: number },
): T {
  return query.month && query.year
    ? {
        ...report,
        filename: `${report.filename}_${query.year}_${String(query.month).padStart(2, '0')}`,
      }
    : report;
}

// The original release's PAYROLL_VIEW_ROLES collapses to [ADMIN, HR], same
// convention used throughout Payroll/Reimbursements/Loans/Settlements.
@ApiTags('reports')
@ApiBearerAuth('access-token')
@Controller('reports/payroll')
@Roles(Role.ADMIN, Role.HR)
@UseGuards(RolesGuard, StatutoryEnabledGuard)
@UseInterceptors(ExportAuditInterceptor)
@Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
export class PayrollReportsController {
  constructor(
    private readonly payrollReportsService: PayrollReportsService,
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly salaryStructurePdf: SalaryStructurePdfService,
  ) {}

  // Every active employee's current salary structure in one file (not tied to a payroll run).
  @Get('salary-structures')
  async salaryStructures(
    @Query() query: SalaryStructuresReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.salaryStructurePdf.bulkReport(caller.organizationId, query.asOf, query.companyId);
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...report,
      format: query.format ?? 'xlsx',
    });
  }

  @Get('salary-register')
  async salaryRegister(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.salaryRegisterReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('bank-transfer')
  async bankTransfer(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.bankTransferReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('journal')
  async journal(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.journalReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('income-tax')
  async incomeTax(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.incomeTaxReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('pf')
  @RequiresStatutory('pfEnabled')
  async pf(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.pfReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('esi')
  @RequiresStatutory('esiEnabled')
  async esi(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.esiReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('nps')
  @RequiresStatutory('npsEnabled')
  async nps(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.npsReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('pt')
  @RequiresStatutory('ptEnabled')
  async pt(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.ptReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('employer-contributions')
  async employerContributions(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.employerContributionsReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('bonus')
  @RequiresStatutory('bonusEnabled')
  async bonus(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.bonusReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  @Get('ctc')
  async ctc(
    @Query() query: PayrollReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.ctcReport(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...named(report, query),
      format: query.format ?? 'xlsx',
    });
  }

  // 'form16' kept for older clients; Form 130 replaces Form 16 from 1-Apr-2026.
  @Get(['form130', 'form16'])
  async form16(
    @Query() query: Form16ReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.form16Report(
      query,
      caller.organizationId,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...report,
      format: query.format ?? 'xlsx',
    });
  }

  @Get('audit')
  async audit(
    @Query() query: PayrollAuditReportQueryDto,
    @CurrentUser() caller: Caller,
    @Res() res: Response,
  ) {
    const report = await this.payrollReportsService.payrollAuditReport(
      query,
      caller.organizationId,
      caller.role,
    );
    await sendReportBranded(res, this.scopedPrisma, caller.organizationId, {
      ...report,
      format: query.format ?? 'xlsx',
    });
  }
}
