import { IsIndianMobile } from '../../common/indian-mobile';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
  IsIn,
} from 'class-validator';
import { Type } from 'class-transformer';

// Plain text only: no angle brackets (markup) in anything that is printed on a payslip.
const PLAIN_TEXT = /^[^<>]*$/;
const PLAIN_TEXT_MESSAGE = '$property cannot contain < or > characters';
// A template's name is a label people pick from a list: it needs at least one letter or digit, and only letters,
// digits, spaces and a few ordinary marks ( _ - . , & ' # + : and brackets ). "....", "/" or "?" alone are not names.
export const TEMPLATE_NAME =
  /^(?=.*[\p{L}\p{N}])[\p{L}\p{M}\p{N} _\-.,&()'’#+:]+$/u;
export const TEMPLATE_NAME_MESSAGE =
  "name must contain a letter or a number, and only letters, numbers, spaces and the marks _ - . , & ( ) ' # + :";
const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const HEX_MESSAGE = '$property must be a hex color such as #0646b8';
// Never an address on someone else's server: a stored file key or one of our own signed /files/ paths.
const OWN_FILE = /^(?![a-z][a-z0-9+.-]*:|\/\/)[^<>"'\s]{1,2000}$/i;
import { HeaderStyle, PayslipFontFamily } from '@prisma/client';

export class PayslipExtraLineDto {
  @IsString()
  @MinLength(1)
  @MaxLength(30)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  label!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(60)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  value!: string;

  @IsIn(['header', 'footer'])
  place!: 'header' | 'footer';
}

export class CreatePayrollTemplateDto {
  @IsOptional()
  @IsString()
  brandId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => PayslipExtraLineDto)
  extraLines?: PayslipExtraLineDto[];

  @ApiPropertyOptional({ default: 'Default Template' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  @Matches(TEMPLATE_NAME, { message: TEMPLATE_NAME_MESSAGE })
  name?: string;

  @ApiPropertyOptional({
    description:
      'Forced true regardless of this value if the org has no templates yet',
  })
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(OWN_FILE, {
    message: 'companyLogoUrl must be an image uploaded to this organization',
  })
  companyLogoUrl?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  companyName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  companyAddress?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @ValidateIf((o: CreatePayrollTemplateDto) => o.companyEmail !== '')
  @IsEmail()
  @MaxLength(150)
  companyEmail?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Matches(/^$|^https?:\/\/[^\s<>"']+\.[^\s<>"']+$/, {
    message:
      'companyWebsite must be a web address starting with http:// or https://',
  })
  companyWebsite?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsIndianMobile()
  companyContactNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(HEX_COLOR, { message: HEX_MESSAGE })
  primaryColor?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(HEX_COLOR, { message: HEX_MESSAGE })
  secondaryColor?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(HEX_COLOR, { message: HEX_MESSAGE })
  accentColor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  footerText?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  signatoryName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  signatoryDesignation?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(PLAIN_TEXT, { message: PLAIN_TEXT_MESSAGE })
  watermarkText?: string;

  @ApiPropertyOptional({ enum: HeaderStyle })
  @IsOptional()
  @IsEnum(HeaderStyle)
  headerStyle?: HeaderStyle;
  // Blank means "use the Primary Color" (that is what the editor's label says and what the form starts with). An empty
  // string used to reach the hex check and be refused as 'headerColor must be a hex color', so saving or previewing a
  // new template failed until a colour was typed. Blank is now stored as null.
  @ApiPropertyOptional({ nullable: true })
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  @IsOptional()
  @IsString()
  @Matches(HEX_COLOR, { message: HEX_MESSAGE })
  headerColor?: string | null;
  @ApiPropertyOptional({ enum: PayslipFontFamily })
  @IsOptional()
  @IsEnum(PayslipFontFamily)
  fontFamily?: PayslipFontFamily;
  @ApiPropertyOptional({ default: 9 })
  @IsOptional()
  @IsInt()
  @Min(6)
  @Max(14)
  fontSize?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showCompanyAddress?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showPAN?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showUAN?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showESIC?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showPFNumber?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showBankDetails?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showEmployerContributions?: boolean;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  hiddenEmployerContributionCodes?: string[];
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showCTC?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showYTD?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showQRCode?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  showFooter?: boolean;

  @IsOptional()
  @IsBoolean()
  showSignatory?: boolean;
}
