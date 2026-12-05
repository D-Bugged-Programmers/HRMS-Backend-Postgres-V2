import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsNumber, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';

const LIMIT = 100_000_000;

// A money column of the salary sheet; arrears columns may be negative (a recovery), the rest may not.
const Money = (min = 0) => (target: object, key: string) => {
  Type(() => Number)(target, key);
  IsNumber()(target, key);
  Min(min)(target, key);
  Max(LIMIT)(target, key);
};

const Days = () => (target: object, key: string) => {
  Type(() => Number)(target, key);
  IsNumber()(target, key);
  Min(0)(target, key);
  Max(31)(target, key);
};

export class PayrollHistoryRowDto {
  @IsString()
  @MaxLength(60)
  employeeCode!: string;

  @Days() workingDays!: number;
  @Days() lopDays!: number;
  @Days() arrearDays!: number;

  @Money() basic!: number;
  @Money() hra!: number;
  @Money() otherAllowance!: number;
  @Money(-LIMIT) basicArrear!: number;
  @Money(-LIMIT) hraArrear!: number;
  @Money(-LIMIT) otherArrear!: number;
  @Money() overtime!: number;
  @Money(-LIMIT) arrears!: number;
  @Money() totalGross!: number;

  @Money() loan!: number;
  @Money() pf!: number;
  @Money() pt!: number;
  @Money() esic!: number;
  @Money() lwf!: number;
  @Money() tds!: number;
  @Money() totalDeduction!: number;
  @Money(-LIMIT) netPay!: number;
}

export class PayrollHistoryImportDto {
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => PayrollHistoryRowDto)
  rows!: PayrollHistoryRowDto[];

  @IsBoolean()
  dryRun!: boolean;
}

export class PayrollHistoryQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month!: number;

  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;
}
