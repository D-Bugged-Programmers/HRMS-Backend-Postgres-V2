import { HealthController } from './health.controller';
import { BulkProgressController } from './bulk-progress.controller';
import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { requestContextMiddleware } from './common/request-context';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { RequestSanityInterceptor } from './common/request-sanity.interceptor';
import { ProfilePhotoSigningInterceptor } from './common/profile-photo-signing.interceptor';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { loggerModuleOptions } from './common/logger.config';
import { redisEnabled } from './common/redis.config';
import { RedisThrottlerStorage } from './common/redis-throttler-storage';
import { RedisThrottlerStorageModule } from './common/redis-throttler-storage.module';
import { RedisCacheModule } from './common/redis-cache.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AppVersionModule } from './app-version/app-version.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { DepartmentsModule } from './departments/departments.module';
import { EmployeesModule } from './employees/employees.module';
import { HolidaysModule } from './holidays/holidays.module';
import { WorkLocationsModule } from './work-locations/work-locations.module';
import { LeaveBalancesModule } from './leave-balances/leave-balances.module';
import { LeaveTypesModule } from './leave-types/leave-types.module';
import { CompOffsModule } from './comp-offs/comp-offs.module';
import { LeavesModule } from './leaves/leaves.module';
import { SalaryComponentsModule } from './salary-components/salary-components.module';
import { PayrollSettingsModule } from './payroll-settings/payroll-settings.module';
import { EmployeeSalaryComponentsModule } from './employee-salary-components/employee-salary-components.module';
import { PayrollTemplatesModule } from './payroll-templates/payroll-templates.module';
import { StatutoryConfigModule } from './statutory-config/statutory-config.module';
import { TaxSlabsModule } from './tax-slabs/tax-slabs.module';
import { TaxDeclarationsModule } from './tax-declarations/tax-declarations.module';
import { AttendanceModule } from './attendance/attendance.module';
import { BiometricSyncModule } from './biometric-sync/biometric-sync.module';
import { OvertimeModule } from './overtime/overtime.module';
import { FieldTrackingModule } from './field-tracking/field-tracking.module';
import { PerformanceRatingsModule } from './performance-ratings/performance-ratings.module';
import { SelfReviewsModule } from './self-reviews/self-reviews.module';
import { RosterModule } from './roster/roster.module';
import { CompanyPerformanceModule } from './company-performance/company-performance.module';
import { TdsComplianceModule } from './tds-compliance/tds-compliance.module';
import { LeaveEncashmentsModule } from './leave-encashments/leave-encashments.module';
import { LeaveGrantsModule } from './leave-grants/leave-grants.module';
import { PayrollModule } from './payroll/payroll.module';
import { ReimbursementsModule } from './reimbursements/reimbursements.module';
import { LoansModule } from './loans/loans.module';
import { SettlementsModule } from './settlements/settlements.module';
import { OffboardingModule } from './offboarding/offboarding.module';
import { ResignationsModule } from './resignations/resignations.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { ReportsModule } from './reports/reports.module';
import { FilesModule } from './files/files.module';
import { AuditLogModule } from './audit-log/audit-log.module';
import { EmployeeTimelineModule } from './employee-timeline/employee-timeline.module';
import { ApprovalDelegationModule } from './approval-delegation/approval-delegation.module';
import { DocumentsModule } from './documents/documents.module';
import { AskHrModule } from './ask-hr/ask-hr.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ApprovalsDigestModule } from './approvals-digest/approvals-digest.module';
import { ScheduledRemindersModule } from './scheduled-reminders/scheduled-reminders.module';
import { HrEventsModule } from './hr-events/hr-events.module';
import { EmailTemplatesModule } from './email-templates/email-templates.module';
import { OrgListItemsModule } from './org-list-items/org-list-items.module';
import { CustomFieldsModule } from './custom-fields/custom-fields.module';
import { ControlCenterModule } from './control-center/control-center.module';
import { WorkSchedulesModule } from './work-schedules/work-schedules.module';
import { LettersModule } from './letters/letters.module';
import { JoiningModule } from './joining/joining.module';
import { OrgHealthModule } from './org-health/org-health.module';
import { CompanyBrandsModule } from './company-brands/company-brands.module';
import { LetterTemplatesModule } from './letter-templates/letter-templates.module';
import { LeaveTrackerModule } from './leave-tracker/leave-tracker.module';
import { PrivacyModule } from './privacy/privacy.module';
import { AccessControlModule } from './access-control/access-control.module';
import { AssetsModule } from './assets/assets.module';
import { PlatformInternalModule } from './platform-internal/platform-internal.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { PasswordRotationGuard } from './common/guards/password-rotation.guard';
import { ModuleAccessModule } from './module-access/module-access.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { MaintenanceGuard } from './maintenance/maintenance.guard';
import { PlatformBrandModule } from './platform-brand/platform-brand.module';
import { AccountManagementModule } from './account-management/account-management.module';
import { MyRequestsModule } from './my-requests/my-requests.module';
import { ModuleGuard } from './module-access/module.guard';
import { WfhHiddenInterceptor } from './module-access/wfh-hidden.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

@Module({
  imports: [
    // Structured (pino) logging app-wide — see logger.config.ts for why
    // this needs zero changes to the existing new Logger(X.name) call
    // sites scattered across the codebase.
    LoggerModule.forRoot(loggerModuleOptions()),
    // Global default: 100 req / 60s per IP. Auth routes override this
    // much tighter via @Throttle() on the individual routes (see
    // auth.controller.ts) — this is just the floor for everything else.
    // Storage is Redis-backed (shared across instances) when REDIS_URL is
    // set, same opt-in-driver convention as everywhere else — unset falls
    // back to @nestjs/throttler's own in-memory storage, unchanged.
    // forRootAsync + inject (not a manually-`new`'d instance) so
    // RedisThrottlerStorage is a real Nest-managed provider and its
    // onModuleDestroy actually runs on app shutdown — see that class's
    // own comment for why a manually-constructed one leaked connections.
    RedisThrottlerStorageModule,
    ThrottlerModule.forRootAsync({
      inject: [RedisThrottlerStorage],
      useFactory: (storage: RedisThrottlerStorage) => ({
        // Default 300 requests/min per client (a page load fires ~11 calls); overridable (THROTTLE_LIMIT) so load/QA runs that legitimately
        // exceed it can be pointed at a dedicated instance without touching the shipped default.
        throttlers: [
          { ttl: 60_000, limit: Number(process.env.THROTTLE_LIMIT) || 300 },
        ],
        storage: redisEnabled() ? storage : undefined,
      }),
    }),
    // Enables @Cron() handlers app-wide — currently 19 jobs: HrEventsService's
    // hourly birthday/work-anniversary email job (acts at 09:00 org-local), AttendanceService's daily
    // absence sweep plus its 08:00 (org-local) absence notices, LeaveTypesService's two daily jobs, ApprovalsDigestService's
    // weekday job, and the nine scheduled-reminders jobs (probation, payroll
    // cut-off, statutory due dates, missed punch-out, approval escalation,
    // leave expiry, missing documents, tax declaration, exit clearance).
    ScheduleModule.forRoot(),
    PrismaModule,
    AppVersionModule,
    RedisCacheModule,
    AuthModule,
    UsersModule,
    OrganizationsModule,
    DepartmentsModule,
    EmployeesModule,
    HolidaysModule,
    WorkLocationsModule,
    LeaveBalancesModule,
    LeaveTypesModule,
    CompOffsModule,
    LeavesModule,
    SalaryComponentsModule,
    PayrollSettingsModule,
    EmployeeSalaryComponentsModule,
    PayrollTemplatesModule,
    StatutoryConfigModule,
    TaxSlabsModule,
    TaxDeclarationsModule,
    AttendanceModule,
    BiometricSyncModule,
    OvertimeModule,
    FieldTrackingModule,
    PerformanceRatingsModule,
    SelfReviewsModule,
    RosterModule,
    CompanyPerformanceModule,
    TdsComplianceModule,
    LeaveEncashmentsModule,
    LeaveGrantsModule,
    PayrollModule,
    ReimbursementsModule,
    LoansModule,
    SettlementsModule,
    OffboardingModule,
    JoiningModule,
    OrgHealthModule,
    CompanyBrandsModule,
    ResignationsModule,
    DashboardModule,
    ReportsModule,
    FilesModule,
    AuditLogModule,
    EmployeeTimelineModule,
    ApprovalDelegationModule,
    DocumentsModule,
    AskHrModule,
    NotificationsModule,
    HrEventsModule,
    ApprovalsDigestModule,
    ScheduledRemindersModule,
    EmailTemplatesModule,
    OrgListItemsModule,
    CustomFieldsModule,
    ControlCenterModule,
    ModuleAccessModule,
    MaintenanceModule,
    PlatformBrandModule,
    AccountManagementModule,
    MyRequestsModule,
    WorkSchedulesModule,
    LettersModule,
    LetterTemplatesModule,
    LeaveTrackerModule,
    PrivacyModule,
    AccessControlModule,
    AssetsModule,
    PlatformInternalModule,
  ],
  controllers: [AppController, HealthController, BulkProgressController],
  providers: [
    AppService,
    // Every route requires a valid access token by default; @Public()
    // (register/login/refresh/logout) is the explicit opt-out. Keeps
    // "forgot to protect a route" from being the default failure mode,
    // the opposite of the original release where each route file had to
    // remember to add `protect` itself.
    { provide: APP_INTERCEPTOR, useClass: RequestSanityInterceptor },
    // Signs profile-photo keys in the approvals / payroll / performance / attendance lists (see the interceptor).
    { provide: APP_INTERCEPTOR, useClass: ProfilePhotoSigningInterceptor },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Runs after JwtAuthGuard in the guard chain (registration order),
    // so an already-401'd request doesn't also consume a rate-limit slot.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // Defense in depth: @Roles()/@SelfOrRoles() previously did nothing
    // unless the route ALSO carried @UseGuards(RolesGuard) — every
    // decorated route currently pairs them correctly, but the failure mode
    // was silent (a forgotten @UseGuards left an HR-only route wide open,
    // with no type error and no failing test). Registering it globally
    // makes the decorator alone sufficient. Routes with neither decorator
    // are unaffected: the guard returns true before reading request.user,
    // so @Public() routes still work. Routes that keep their explicit
    // @UseGuards(RolesGuard) simply run the same pure check twice.
    { provide: APP_GUARD, useClass: RolesGuard },
    // Blocks every non-allowlisted route while User.mustChangePassword is
    // still true. The clients already show a blocking force-change screen,
    // but nothing enforced it server-side: an emailed temporary password
    // could drive the whole API without ever being rotated.
    { provide: APP_GUARD, useClass: PasswordRotationGuard },
    // Refuses routes of a module the company's Super Admin switched off (module.* flags in the Control Center).
    { provide: APP_GUARD, useClass: ModuleGuard },
    // While the Control Panel's maintenance mode is on, signed-in HRMS requests get 503 MAINTENANCE (allowlisted accounts excepted).
    { provide: APP_GUARD, useClass: MaintenanceGuard },
    { provide: APP_INTERCEPTOR, useClass: WfhHiddenInterceptor },
    // Every error response (HttpException or not) comes out in one
    // consistent {statusCode, message, error, path, timestamp} shape —
    // see the filter for why message/error are preserved as Nest
    // produces them rather than reshaped.
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule {
  // Every request gets an id (X-Request-Id) and its client IP / user are made available to the audit trail.
  configure(consumer: MiddlewareConsumer) {
    // Not the sign-in routes: they are hit in bursts by anonymous callers, carry their own IP into the audit trail, and
    // have no signed-in user to attribute anyway.
    consumer
      .apply(requestContextMiddleware)
      .exclude({ path: 'auth/*path', method: RequestMethod.ALL })
      .forRoutes('*path');
  }
}
