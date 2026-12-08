import { CompanyBrandsModule } from '../company-brands/company-brands.module';
import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { PayrollReportsController } from './payroll-reports.controller';
import { PayrollReportsService } from './payroll-reports.service';
import { CustomReportController } from './custom-report.controller';
import { CustomReportService } from './custom-report.service';
import { ScheduledReportsController } from './scheduled-reports.controller';
import { ScheduledReportsService } from './scheduled-reports.service';
import { OpsReportsController } from './ops-reports.controller';
import { OpsReportsService } from './ops-reports.service';
import { EcrController } from './ecr.controller';
import { EcrService } from './ecr.service';
import { StatutoryFilingsController } from './statutory-filings.controller';
import { StatutoryReturnsController } from './statutory-returns.controller';
import { StatutoryReturnsService } from './statutory-returns.service';
import { LeaveTrackerModule } from '../leave-tracker/leave-tracker.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { PrivacyModule } from '../privacy/privacy.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { FieldTrackingModule } from '../field-tracking/field-tracking.module';
import { EmployeeSalaryComponentsModule } from '../employee-salary-components/employee-salary-components.module';

@Module({
  imports: [
    AttendanceModule,
    LeaveTrackerModule,
    DashboardModule,
    PrivacyModule,
    NotificationsModule,
    AuditLogModule,
    FieldTrackingModule,
    CompanyBrandsModule,
    // Reports > Salary structures reuses the structure figures the printed Salary Structure shows.
    EmployeeSalaryComponentsModule,
  ],
  controllers: [
    StatutoryFilingsController,
    ReportsController,
    PayrollReportsController,
    CustomReportController,
    EcrController,
    OpsReportsController,
    ScheduledReportsController,
    StatutoryReturnsController,
  ],
  providers: [
    ReportsService,
    PayrollReportsService,
    CustomReportService,
    EcrService,
    OpsReportsService,
    ScheduledReportsService,
    StatutoryReturnsService,
  ],
})
export class ReportsModule {}
