import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class UpdatePayrollSettingsDto {
  // financialYearStartMonth, currency, and currencySymbol are NOT here —
  // Organization Settings > Policies is their single source of truth
  // (PayrollSettingsService.getOrCreate overlays those onto every read),
  // so this endpoint deliberately can't write them.

  @ApiPropertyOptional({
    description: '0 = last working day of month, 1-31 = fixed day',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(31)
  processingDay?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(31)
  paymentDay?: number;

  @ApiPropertyOptional({ enum: ['nearest', 'up', 'down', 'none'] })
  @IsOptional()
  @IsIn(['nearest', 'up', 'down', 'none'])
  roundingRule?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  roundingDecimals?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  pfEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  esiEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  ptEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  lwfEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  npsEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  gratuityEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  bonusEnabled?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  incomeTaxEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  pfEmployeeRate?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  pfEmployerRate?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000000)
  pfWageCeiling?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  esiEmployeeRate?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  esiEmployerRate?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000000)
  esiWageCeiling?: number;

  @ApiPropertyOptional({ type: [Object], description: '[{upTo, amount}, ...]' })
  @IsOptional()
  @IsArray()
  ptSlabs?: { upTo: number | null; amount: number }[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000000)
  lwfEmployeeAmount?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000000)
  lwfEmployerAmount?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  npsEmployerRate?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  gratuityRate?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  compOffExpiryDays?: number;
  // How many days back a comp-off may be claimed for; null clears the limit.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  compOffClaimWithinDays?: number | null;

  // Overtime multipliers: not less than 2x (Code on Wages, 2019, section 14), up to 10x.
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(2, { message: 'otRegularRate must be at least 2 - overtime is paid at not less than twice the normal rate of wages (Code on Wages, section 14).' })
  @Max(10)
  otRegularRate?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(2, { message: 'otHolidayRate must be at least 2 - overtime is paid at not less than twice the normal rate of wages (Code on Wages, section 14).' })
  @Max(10)
  otHolidayRate?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(2, { message: 'otWeekendRate must be at least 2 - overtime is paid at not less than twice the normal rate of wages (Code on Wages, section 14).' })
  @Max(10)
  otWeekendRate?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(2, { message: 'otNightRate must be at least 2 - overtime is paid at not less than twice the normal rate of wages (Code on Wages, section 14).' })
  @Max(10)
  otNightRate?: number;

  // The overtime rate basis: the full-month total of these earning components (Basic by default), divided by the hours
  // (per hour) and days (per day of pay) in a month. Defaults: Basic, 208 hours, 30 days.
  @ApiPropertyOptional({ type: [String], description: 'Earning component codes whose full-month total makes up the overtime rate (e.g. BASIC, DA).' })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  overtimeRateComponents?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(400)
  overtimeHoursPerMonth?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(31)
  overtimeDaysPerMonth?: number;

  // How weekend/holiday work is compensated - { defaultKey, options: [{ key, label, compOffDays, payDays }] }.
  // Validated in PayrollSettingsService.update (overtime/work-compensation.ts).
  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  workCompensation?: Record<string, unknown>;

  // Scale variable pay by the company's achievement % and hold it until that
  // % is entered (Payroll Settings > Company Performance).
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  companyPerformanceEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Only HR-verified tax declarations affect TDS (a SUBMITTED one is otherwise used as declared).',
  })
  @IsOptional()
  @IsBoolean()
  taxDeclarationRequiresVerification?: boolean;

  @ApiPropertyOptional({
    description:
      'Employees may switch their tax regime themselves, once a financial year. HR/Admin can always change it.',
  })
  @IsOptional()
  @IsBoolean()
  taxRegimeEmployeeChange?: boolean;

  @ApiPropertyOptional({
    description:
      'Last calendar month (1-12) of the financial year in which employees may switch regime; null = until the year ends.',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  taxRegimeCutoffMonth?: number | null;

  @ApiPropertyOptional({
    description:
      'Section 206AA: withhold at the higher of normal TDS and 20% for an employee without a valid PAN.',
  })
  @IsOptional()
  @IsBoolean()
  higherTdsWithoutPan?: boolean;

  @ApiPropertyOptional({
    description:
      'Give back TDS withheld in excess of the tax on income actually earned when an employee leaves.',
  })
  @IsOptional()
  @IsBoolean()
  refundExcessTdsOnExit?: boolean;

  @ApiPropertyOptional({
    description:
      'SBI benchmark rate (%) used to value the perquisite of a concessional employer loan; 0 = off.',
    minimum: 0,
    maximum: 30,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(30)
  perquisiteLoanBenchmarkRate?: number;
}
