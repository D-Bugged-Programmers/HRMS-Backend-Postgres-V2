// Purpose: ESIC monthly contribution upload sheet and Professional Tax return working papers for a month.
// Important: ADMIN/HR only, export-audited and throttled. The ESIC sheet is refused while members have blocking
//   problems (e.g. no ESIC number) unless the caller explicitly leaves them out.
import { statutorySwitchesToday } from '../statutory-config/statutory-switches';
import { RequiresStatutory, StatutoryEnabledGuard } from '../statutory-config/statutory-enabled.guard';
import { EcrService } from './ecr.service';
import { buildStatutoryDues } from './statutory-dues';
import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role, User } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ExportAuditInterceptor } from '../common/sensitive-audit';
import { EXPENSIVE_OP_THROTTLE_LIMIT } from '../common/throttle.constants';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { sendReportBranded } from './report-branding';
import { currentFinancialYear, previousMonthPeriod } from './report-period';
import type { ReportFormat } from './report-export';
import { StatutoryReturnsService } from './statutory-returns.service';

type Caller = Omit<User, 'password'>;

export class ReturnQueryDto {
  // Not given: the month that has just ended (the one a return is filed for).
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month: number = previousMonthPeriod().month;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year: number = previousMonthPeriod().year;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  skipInvalid?: boolean;

  @IsOptional()
  @IsIn(['xlsx', 'csv', 'pdf'])
  format?: ReportFormat;

  // 'ALL' (or left out) = every company with the organization's codes; 'MAIN' = people with no sister company; or a sister company's id.
  @IsOptional()
  @IsString()
  @MaxLength(60)
  companyId?: string;
}

export class BonusQueryDto {
  // Financial year as YYYY-YY, e.g. 2026-27. Not given: the current one.
  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, {
    message: 'financialYear must look like 2026-27.',
  })
  financialYear: string = currentFinancialYear();

  // 'ALL' (or left out) = every company; 'MAIN' = people with no sister company; or a sister company's id.
  @IsOptional()
  @IsString()
  @MaxLength(60)
  companyId?: string;
}

@ApiTags('reports')
@ApiBearerAuth('access-token')
@Controller('reports/payroll')
@Roles(Role.ADMIN, Role.HR)
@UseGuards(RolesGuard, StatutoryEnabledGuard)
@Throttle({ default: { limit: EXPENSIVE_OP_THROTTLE_LIMIT, ttl: 60_000 } })
export class StatutoryReturnsController {
  constructor(
    private readonly service: StatutoryReturnsService,
    private readonly ecr: EcrService,
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
  ) {}

  // What to pay and by when for the month's PF, ESI, Professional Tax and LWF, on one page.
  @Get('statutory-dues')
  async statutoryDues(@Query() q: ReturnQueryDto, @CurrentUser() c: Caller) {
    const [pf, esi, pt, lwf] = await Promise.all([
      this.ecr.build(q.month, q.year, c.organizationId, {
        skipInvalid: true,
        companyId: q.companyId,
      }),
      this.service.esic(q.month, q.year, c.organizationId, q.companyId),
      this.service.pt(q.month, q.year, c.organizationId, q.companyId),
      this.service.lwf(q.month, q.year, c.organizationId, q.companyId),
    ]);
    const on = await statutorySwitchesToday(this.scopedPrisma, c.organizationId);
    const onByKey: Record<string, boolean> = { PF: on.pfEnabled, ESI: on.esiEnabled, PT: on.ptEnabled, LWF: on.lwfEnabled };
    const built = buildStatutoryDues({
      pf: { members: pf.members, ready: pf.ready, challan: pf.challan },
      esi,
      pt,
      lwf,
    });
    const dues = built.dues.filter((d) => onByKey[d.key] !== false);
    return {
      month: q.month,
      year: q.year,
      dues,
      total: Math.round(dues.reduce((sum, d) => sum + d.amount, 0) * 100) / 100,
    };
  }

  @Get('esic-return/preview')
  @RequiresStatutory('esiEnabled')
  esicPreview(@Query() q: ReturnQueryDto, @CurrentUser() c: Caller) {
    return this.service.esic(q.month, q.year, c.organizationId, q.companyId);
  }

  @Get('esic-return')
  @RequiresStatutory('esiEnabled')
  @UseInterceptors(ExportAuditInterceptor)
  async esicDownload(
    @Query() q: ReturnQueryDto,
    @CurrentUser() c: Caller,
    @Res() res: Response,
  ) {
    const r = await this.service.esic(
      q.month,
      q.year,
      c.organizationId,
      q.companyId,
    );
    if (r.members === 0) {
      throw new BadRequestException(
        'No ESIC-covered members found in locked payroll for this month — nothing to upload.',
      );
    }
    if (r.errors.length > 0 && !q.skipInvalid) {
      throw new BadRequestException(
        `The ESIC sheet cannot be uploaded as is: ${r.errors
          .slice(0, 5)
          .map((e) => `${e.name} — ${e.message}`)
          .join(
            ' | ',
          )}${r.errors.length > 5 ? ` (+${r.errors.length - 5} more)` : ''}`,
      );
    }
    if (r.rows.length === 0) {
      throw new BadRequestException(
        'Every ESIC member has a blocking problem, so there is nothing to upload — see the check for details.',
      );
    }
    const wb = this.service.esicWorkbook(r.rows);
    const csv = q.format === 'csv';
    const buf = csv ? await wb.csv.writeBuffer() : await wb.xlsx.writeBuffer();
    res.set({
      'Content-Type': csv
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${r.fileBase}.${csv ? 'csv' : 'xlsx'}"`,
      'X-ESIC-Members': String(r.rows.length),
      'X-ESIC-Skipped': String(r.errors.length),
    });
    res.end(Buffer.from(buf));
  }

  @Get('pt-return/preview')
  @RequiresStatutory('ptEnabled')
  ptPreview(@Query() q: ReturnQueryDto, @CurrentUser() c: Caller) {
    return this.service
      .pt(q.month, q.year, c.organizationId, q.companyId)
      .then(({ members, ...rest }) => ({
        ...rest,
        employees: members.length,
      }));
  }

  @Get('pt-return')
  @RequiresStatutory('ptEnabled')
  @UseInterceptors(ExportAuditInterceptor)
  async ptMembers(
    @Query() q: ReturnQueryDto,
    @CurrentUser() c: Caller,
    @Res() res: Response,
  ) {
    const report = await this.service.ptMemberReport(
      q.month,
      q.year,
      c.organizationId,
      q.companyId,
    );
    await sendReportBranded(res, this.scopedPrisma, c.organizationId, {
      ...report,
      format: q.format ?? 'xlsx',
    });
  }

  @Get('pt-return/summary')
  @RequiresStatutory('ptEnabled')
  @UseInterceptors(ExportAuditInterceptor)
  async ptSummary(
    @Query() q: ReturnQueryDto,
    @CurrentUser() c: Caller,
    @Res() res: Response,
  ) {
    const report = await this.service.ptSummaryReport(
      q.month,
      q.year,
      c.organizationId,
      q.companyId,
    );
    await sendReportBranded(res, this.scopedPrisma, c.organizationId, {
      ...report,
      format: q.format ?? 'xlsx',
    });
  }

  // Annual statutory bonus payable for a financial year (HR/Admin).
  @Get('statutory-bonus')
  @RequiresStatutory('bonusEnabled')
  statutoryBonus(@Query() q: BonusQueryDto, @CurrentUser() c: Caller) {
    return this.service.statutoryBonus(
      q.financialYear,
      c.organizationId,
      q.companyId,
    );
  }

  @Get('lwf-return/preview')
  @RequiresStatutory('lwfEnabled')
  lwfPreview(@Query() q: ReturnQueryDto, @CurrentUser() c: Caller) {
    return this.service
      .lwf(q.month, q.year, c.organizationId, q.companyId)
      .then(({ members, ...rest }) => ({
        ...rest,
        employees: members.length,
      }));
  }

  @Get('lwf-return')
  @RequiresStatutory('lwfEnabled')
  @UseInterceptors(ExportAuditInterceptor)
  async lwfDownload(
    @Query() q: ReturnQueryDto,
    @CurrentUser() c: Caller,
    @Res() res: Response,
  ) {
    const report = await this.service.lwfReport(
      q.month,
      q.year,
      c.organizationId,
      q.companyId,
    );
    await sendReportBranded(res, this.scopedPrisma, c.organizationId, {
      ...report,
      format: q.format ?? 'xlsx',
    });
  }
}
