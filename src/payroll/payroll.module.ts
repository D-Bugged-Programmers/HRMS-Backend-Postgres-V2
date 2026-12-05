import { Module } from '@nestjs/common';
import { PrivacyModule } from '../privacy/privacy.module';
import { PayrollController } from './payroll.controller';
import { PayslipVerifyController } from './payslip-verify.controller';
import { PayrollService } from './payroll.service';
import { CompanyBrandsModule } from '../company-brands/company-brands.module';
import { PayslipPdfService } from './payslip-pdf.service';
import { PayslipEmailQueueService } from './payslip-email-queue.service';
import { PayslipEmailWorker } from './payslip-email.worker';
import { PayrollSettingsModule } from '../payroll-settings/payroll-settings.module';
import { StatutoryConfigModule } from '../statutory-config/statutory-config.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { EmployeeTimelineModule } from '../employee-timeline/employee-timeline.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailTemplatesModule } from '../email-templates/email-templates.module';
import { OpeningBalancesController } from './opening-balances.controller';
import { OpeningBalancesService } from './opening-balances.service';
import { LoansModule } from '../loans/loans.module';
import { LeaveBalancesModule } from '../leave-balances/leave-balances.module';
import { EmployeeSalaryComponentsModule } from '../employee-salary-components/employee-salary-components.module';
import { SalaryStructureUploadService } from './salary-structure-upload.service';
import { PayrollHistoryController } from './payroll-history.controller';
import { PayrollHistoryService } from './payroll-history.service';

@Module({
  imports: [
    PayrollSettingsModule,
    StatutoryConfigModule,
    AuditLogModule,
    EmployeeTimelineModule,
    NotificationsModule,
    EmailTemplatesModule,
    LoansModule,
    LeaveBalancesModule,
    EmployeeSalaryComponentsModule,
    PrivacyModule,
    CompanyBrandsModule,
  ],
  controllers: [PayrollController, OpeningBalancesController, PayslipVerifyController, PayrollHistoryController],
  providers: [
    PayrollService,
    OpeningBalancesService,
    PayslipPdfService,
    PayslipEmailQueueService,
    PayslipEmailWorker,
    SalaryStructureUploadService,
    PayrollHistoryService,
  ],
  exports: [PayrollService, PayslipPdfService],
})
export class PayrollModule {}
