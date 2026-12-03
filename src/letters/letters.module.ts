import { Module } from '@nestjs/common';
import {
  LettersController,
  LettersOverviewController,
} from './letters.controller';
import { LettersService } from './letters.service';
import { LetterPdfService } from './letter-pdf.service';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { LetterTemplatesModule } from '../letter-templates/letter-templates.module';
import { EmployeeTimelineModule } from '../employee-timeline/employee-timeline.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailTemplatesModule } from '../email-templates/email-templates.module';

import { CompanyBrandsModule } from '../company-brands/company-brands.module';
import { PayrollSettingsModule } from '../payroll-settings/payroll-settings.module';
import { StatutoryConfigModule } from '../statutory-config/statutory-config.module';

@Module({
  imports: [
    AuditLogModule,
    LetterTemplatesModule,
    EmployeeTimelineModule,
    NotificationsModule,
    EmailTemplatesModule,
    CompanyBrandsModule,
    // The company's PF / ESI share is part of the CTC a letter states.
    PayrollSettingsModule,
    StatutoryConfigModule,
  ],
  controllers: [LettersController, LettersOverviewController],
  providers: [LettersService, LetterPdfService],
  // Exported so completing an exit can email the relieving / experience letters.
  exports: [LettersService],
})
export class LettersModule {}
