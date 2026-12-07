import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { MaintenanceModule } from '../maintenance/maintenance.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAccessStrategy } from './strategies/jwt-access.strategy';
import { UsersModule } from '../users/users.module';
import { EmployeesModule } from '../employees/employees.module';
import { StatutoryConfigModule } from '../statutory-config/statutory-config.module';
import { LeaveTypesModule } from '../leave-types/leave-types.module';
import { SalaryComponentsModule } from '../salary-components/salary-components.module';
import { EmailTemplatesModule } from '../email-templates/email-templates.module';
import { LetterTemplatesModule } from '../letter-templates/letter-templates.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrgListItemsModule } from '../org-list-items/org-list-items.module';
import { DocumentsModule } from '../documents/documents.module';
import { TaxSlabsModule } from '../tax-slabs/tax-slabs.module';
import { PlatformInternalModule } from '../platform-internal/platform-internal.module';

@Module({
  imports: [
    UsersModule,
    // For ControlCenterClient — registration notifies the separate HRMS
    // Control Center so the new org shows up there automatically.
    PlatformInternalModule,
    // For EmployeeIdService only (the founder is Employee #1 of their own
    // org) — see AuthService's constructor comment.
    EmployeesModule,
    // For StatutoryConfigService.seedDefaults — every new org gets all 9
    // statutory modules pre-seeded at registration, same integration
    // point as EmployeeIdService above.
    StatutoryConfigModule,
    // For LeaveTypesService.seedDefaults — every new org gets the standard
    // leave-type set (Casual, Sick, Earned, Maternity, etc.) at
    // registration, same integration point as StatutoryConfigModule above.
    LeaveTypesModule,
    // For SalaryComponentsService.seedDefaults — every new org gets the
    // standard salary-component catalog at registration, same
    // integration point as LeaveTypesModule above.
    SalaryComponentsModule,
    // Holiday Calendar is deliberately NOT seeded at registration — an org's
    // holidays aren't a neutral default (only the 3 fixed dates apply, and
    // only to Indian establishments), so the calendar starts empty and
    // admins add their own. See AuthService.register() for the full note.
    // For EmailTemplatesService.seedDefaults — every new org gets the
    // standard occasion-based email templates (Birthday, Work Anniversary)
    // at registration, same integration point as SalaryComponentsModule above.
    EmailTemplatesModule,
    // For LetterTemplatesService.seedDefaults — every new org gets the 7
    // built-in letter templates (Offer/Appointment/Relieving/Experience
    // Letter/Experience Certificate/Salary Certificate/Full & Final
    // Settlement) at registration, same integration point as
    // EmailTemplatesModule above.
    LetterTemplatesModule,
    // For OrgListItemsService.seedDefaults — every new org gets the
    // standard built-in Employee Category set (Management/Executive/
    // Contract/Intern) at registration, same integration point as
    // LetterTemplatesModule above.
    OrgListItemsModule,
    // For DocumentsService.seedDefaults — every new org starts with the baseline document checklist.
    DocumentsModule,
    // For TaxSlabsService.seedDefaults — every new org starts with both regimes' slabs for the current FY.
    TaxSlabsModule,
    AuditLogModule,
    NotificationsModule,
    // Signing options are passed explicitly per-call in AuthService
    // (different secret/TTL for access vs refresh isn't expressible via a
    // single module-level JwtModule config), so this registration just
    // makes JwtService available for injection.
    JwtModule.register({}),
    // For MaintenanceService: sign-in is refused during maintenance unless the account is on the allowlist.
    MaintenanceModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtAccessStrategy],
  exports: [AuthService],
})
export class AuthModule {}
