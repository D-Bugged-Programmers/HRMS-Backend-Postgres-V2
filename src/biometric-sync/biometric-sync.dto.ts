import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsIP,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  MAX_BACKFILL_DAYS,
  MAX_BATCH_SIZE,
  SQL_NAME_PART,
  SQL_OBJECT_NAME,
} from './biometric-sync.constants';

// ─── Sent by the agent ───

export class BiometricPunchDto {
  /** The user id on the biometric device (COSEC UserID). */
  @ApiProperty({ example: 'EMP0012' })
  @IsString()
  @Length(1, 64)
  deviceUserId!: string;

  /** UTC ISO-8601; the agent converts from the device's local wall-clock time. */
  @ApiProperty({ example: '2026-12-16T04:00:00.000Z' })
  @IsISO8601({ strict: true })
  punchTime!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  deviceId?: string;

  /** Entry/exit as the device reports it (e.g. "IN", "OUT", "0", "1"). Kept for reference only. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(16)
  direction?: string;
}

export class BiometricPunchBatchDto {
  @ApiProperty({ type: [BiometricPunchDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BATCH_SIZE)
  @ValidateNested({ each: true })
  @Type(() => BiometricPunchDto)
  punches!: BiometricPunchDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(32)
  agentVersion?: string;
}

export class BiometricSyncReportDto {
  @ApiProperty({ enum: ['SUCCESS', 'FAILED'] })
  @IsIn(['SUCCESS', 'FAILED'])
  status!: 'SUCCESS' | 'FAILED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  fetched?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  inserted?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  durationMs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  error?: string;

  /** SUCCESS only: the end of the window just read (UTC). The next run starts from here, less lookbackDays. */
  @ApiPropertyOptional({ example: '2026-12-16T13:30:00.000Z' })
  @IsOptional()
  @IsISO8601({ strict: true })
  syncedThrough?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  machineName?: string;
}

export class BiometricDiscoveredColumnDto {
  @ApiProperty()
  @IsString()
  @MaxLength(128)
  name!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(64)
  type!: string;
}

/** What the agent found on the client PC: the view's columns and a few rows (cells as text). */
export class BiometricDiscoveryDto {
  @ApiProperty({ example: 'dbo.Mx_VEW_UserAttendanceEvents' })
  @IsString()
  @MaxLength(260)
  view!: string;

  @ApiProperty({ type: [BiometricDiscoveredColumnDto] })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => BiometricDiscoveredColumnDto)
  columns!: BiometricDiscoveredColumnDto[];

  /** Up to 5 rows; each row is the cell texts in column order. */
  @ApiProperty({
    type: 'array',
    items: { type: 'array', items: { type: 'string' } },
  })
  @IsArray()
  @ArrayMaxSize(5)
  @IsArray({ each: true })
  sample!: string[][];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  error?: string;
}

/** Sent once by the agent on the client PC, with the code an Admin generated. Returns the agent key. */
export class ActivateBiometricAgentDto {
  @ApiProperty({ example: '7KQ2-M9XD-P4HT' })
  @IsString()
  @Length(12, 32)
  code!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  machineName?: string;
}

// ─── Sent by HR / Admin ───

export class UpdateBiometricSyncSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** 5-field cron in the company's timezone, e.g. "0 10,14,19 * * *" = 10:00, 14:00 and 19:00 every day. */
  @ApiPropertyOptional({ example: '0 10,14,19 * * *' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  scheduleCron?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 30 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  lookbackDays?: number;

  /** With no sync yet, the first run reads this many days back. */
  @ApiPropertyOptional({ minimum: 1, maximum: MAX_BACKFILL_DAYS })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_BACKFILL_DAYS)
  initialBackfillDays?: number;

  /** Where the agent reads punches on the client's SQL Server. */
  @ApiPropertyOptional({ type: () => BiometricSourceConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BiometricSourceConfigDto)
  sourceConfig?: BiometricSourceConfigDto;

  /** Public IPs the agent may call from; [] allows any. */
  @ApiPropertyOptional({ type: [String], example: ['203.0.113.10'] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsIP(undefined, { each: true })
  allowedIps?: string[];

  /** Moves the watermark back (or forward) to this time, e.g. to read past days again. */
  @ApiPropertyOptional({ example: '2026-12-01T00:00:00.000Z' })
  @IsOptional()
  @IsISO8601({ strict: true })
  resetSyncedThrough?: string;
}

export class BiometricSourceColumnsDto {
  @ApiProperty({ example: 'UserID' })
  @Matches(SQL_NAME_PART)
  userId!: string;

  @ApiProperty({ example: 'EventDateTime' })
  @Matches(SQL_NAME_PART)
  eventDateTime!: string;

  @ApiPropertyOptional({ example: 'DeviceID' })
  @IsOptional()
  @Matches(SQL_NAME_PART)
  deviceId?: string;

  @ApiPropertyOptional({ example: 'EntryExitType' })
  @IsOptional()
  @Matches(SQL_NAME_PART)
  direction?: string;
}

/** cosec: one view with configurable columns. essl: eTimeTrackLite monthly DeviceLogs_M_YYYY tables (fixed columns). */
export class BiometricSourceConfigDto {
  @ApiProperty({ enum: ['cosec', 'essl'] })
  @IsIn(['cosec', 'essl'])
  type!: 'cosec' | 'essl';

  @ApiPropertyOptional({ example: 'dbo.Mx_VEW_UserAttendanceEvents' })
  @IsOptional()
  @Matches(SQL_OBJECT_NAME)
  view?: string;

  @ApiPropertyOptional({ type: () => BiometricSourceColumnsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BiometricSourceColumnsDto)
  columns?: BiometricSourceColumnsDto;
}

export class CreateBiometricMappingDto {
  @ApiProperty({
    example: '1012',
    description: 'The user id on the biometric device (COSEC UserID).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  deviceUserId!: string;

  @ApiProperty({ description: "The employee's user id (UUID)." })
  @IsUUID()
  employeeId!: string;
}
