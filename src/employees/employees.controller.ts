// Purpose: Exposes employee CRUD plus profile sub-resources — documents, assets, probation, role/status history.
// Responsibilities: Validates DTOs and delegates to EmployeesService (core record) or EmployeeProfileService (sub-resources).
// Important: Roles vary per route (ADMIN/HR, self-or-ADMIN/HR/MANAGER); document/asset read routes have no @Roles() and self-scope in the service.
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { EmployeeDocumentCategory, Role, User } from '@prisma/client';
import { EmployeesService } from './employees.service';
import { EmployeeProfileService } from './employee-profile.service';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { BulkCreateEmployeesDto } from './dto/bulk-create-employees.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { BulkSetAlwaysPresentDto } from './dto/bulk-set-always-present.dto';
import { BulkSetOvertimeDto } from './dto/bulk-set-overtime.dto';
import { BulkResetPasswordsDto, CredentialsExportLogDto } from './dto/bulk-reset-passwords.dto';
import { BulkSetCompanyDto } from './dto/bulk-set-company.dto';
import { BulkUpdateEmployeesDto } from './dto/bulk-update-employees.dto';
import { SendProfileRemindersDto } from './dto/send-profile-reminders.dto';
import { ReassignReportsDto } from './dto/reassign-reports.dto';
import { DeactivateEmployeeDto } from './dto/deactivate-employee.dto';
import { ListEmployeesQueryDto } from './dto/list-employees-query.dto';
import { UpdatePersonalDataDto } from './dto/update-personal-data.dto';
import { ProbationDecisionDto } from './dto/probation-decision.dto';
import { CreateEmployeeDocumentDto } from './dto/create-employee-document.dto';
import { ReviewEmployeeDocumentDto } from './dto/review-employee-document.dto';
import { SetDocumentVisibilityDto } from './dto/set-document-visibility.dto';
import { CreateEmployeeAssetDto } from './dto/create-employee-asset.dto';
import { UpdateEmployeeAssetDto } from './dto/update-employee-asset.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { SelfOrRoles } from '../common/decorators/self-or-roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

type Caller = Omit<User, 'password'>;

@ApiTags('employees')
@ApiBearerAuth('access-token')
@Controller('employees')
export class EmployeesController {
  constructor(
    private readonly employeesService: EmployeesService,
    private readonly employeeProfileService: EmployeeProfileService,
  ) {}

  @Post()
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  create(@Body() dto: CreateEmployeeDto, @CurrentUser() caller: Caller) {
    return this.employeesService.create(dto, caller, caller.organizationId);
  }

  @Post('bulk')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkCreate(
    @Body() dto: BulkCreateEmployeesDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeesService.bulkCreate(
      dto.rows,
      caller,
      caller.organizationId,
      dto.sendWelcomeEmail ?? true,
      dto.dryRun ?? false,
      dto.allowIncomplete ?? false,
    );
  }

  @Get()
  // EMPLOYEE included so Reporting Structure's org-chart view works for
  // everyone, not just ADMIN/HR/MANAGER — see maskFor() in
  // employees.service.ts for the personalData redaction that keeps this
  // safe (an EMPLOYEE caller never sees another employee's bank/PAN/
  // Aadhar/address, same as MANAGER already didn't).
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER, Role.EMPLOYEE)
  @UseGuards(RolesGuard)
  findAll(
    @Query() query: ListEmployeesQueryDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeesService.findAll(query, caller, caller.organizationId);
  }

  // Who is on probation and when it ends, most urgent first. ADMIN/HR: everyone; MANAGER: their department.
  @Get('probation-tracker')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  probationTracker(@CurrentUser() caller: Caller) {
    return this.employeesService.probationTracker(
      caller,
      caller.organizationId,
    );
  }

  // The reporting tree for the Org Chart. Open to every role (name, designation, department only); declared before the
  // :id routes so "org-chart" is not read as an id.
  @Get('org-chart')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER, Role.EMPLOYEE)
  @UseGuards(RolesGuard)
  orgChart(@CurrentUser() caller: Caller) {
    return this.employeesService.orgChart(caller.organizationId);
  }

  // Gives several employees the same company (sister-company name), or none. Before the :id routes so "bulk-company" is not an id.
  @Post('bulk-company')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkSetCompany(@Body() dto: BulkSetCompanyDto, @CurrentUser() caller: Caller) {
    return this.employeesService.bulkSetCompany(dto.employeeIds, dto.brandId, caller, caller.organizationId);
  }

  // New one-time passwords for the chosen people, returned once for the credentials sheet. Before the :id routes.
  @Post('bulk-reset-passwords')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkResetPasswords(@Body() dto: BulkResetPasswordsDto, @CurrentUser() caller: Caller) {
    return this.employeesService.bulkResetPasswords(dto.employeeIds, caller, caller.organizationId);
  }

  // Records that a credentials sheet was downloaded (audit trail).
  @Post('credentials-export-log')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  credentialsExportLog(@Body() dto: CredentialsExportLogDto, @CurrentUser() caller: Caller) {
    return this.employeesService.logCredentialsExport(dto.count, dto.source, caller, caller.organizationId);
  }

  // Marks several employees present on every working day (or back to normal). Before the :id routes so the path is not read as an id.
  @Post('bulk-always-present')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkSetAlwaysPresent(@Body() dto: BulkSetAlwaysPresentDto, @CurrentUser() caller: Caller) {
    return this.employeesService.bulkSetAlwaysPresent(dto.employeeIds, dto.alwaysPresent, dto.from, caller, caller.organizationId);
  }

  // Sets overtime eligibility for several employees (overrides the rule sets). Before the :id routes.
  @Post('bulk-overtime')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkSetOvertime(@Body() dto: BulkSetOvertimeDto, @CurrentUser() caller: Caller) {
    return this.employeesService.bulkSetOvertimeEligibility(dto.employeeIds, dto.eligibility, caller, caller.organizationId);
  }

  // Moves several employees to the same department / reporting manager / work location / designation in one step. Each one goes
  // through the normal single-employee update, so every rule (and the history entry) still applies; failures are listed, not fatal.
  @Post('bulk-update')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkUpdate(@Body() dto: BulkUpdateEmployeesDto, @CurrentUser() caller: Caller) {
    return this.employeesService.bulkUpdate(dto, caller, caller.organizationId);
  }

  // Sends the "finish your profile" reminder to the chosen employees, or to everyone below 100%. Before the :id routes.
  @Post('profile-reminders')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  sendProfileReminders(@Body() dto: SendProfileRemindersDto, @CurrentUser() caller: Caller) {
    return this.employeeProfileService.sendProfileReminders(dto.employeeIds, caller, caller.organizationId);
  }

  // How complete every active employee's profile is, lowest first (HR/Admin). Before the :id routes so "profile-scores" is not read as an id.
  @Get('profile-scores')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  profileScores(@CurrentUser() caller: Caller) {
    return this.employeeProfileService.profileScores(caller, caller.organizationId);
  }

  // Mandatory-document progress for everyone still onboarding - feeds the Pending Onboarding list. Declared before
  // the :id routes so "onboarding-documents" is not read as an id.
  @Get('onboarding-documents')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  onboardingDocuments(@CurrentUser() caller: Caller) {
    return this.employeeProfileService.onboardingDocumentProgress(
      caller,
      caller.organizationId,
    );
  }

  // Org-wide variants — must come before the :id routes below, or Nest
  // would match "assets"/"role-history" as an :id value instead.
  @Get('assets')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  listAllAssets(@CurrentUser() caller: Caller) {
    return this.employeeProfileService.listAllAssets(caller.organizationId);
  }

  @Get('role-history')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  listAllRoleHistory(@CurrentUser() caller: Caller) {
    return this.employeeProfileService.listAllRoleHistory(
      caller.organizationId,
    );
  }

  @Get(':id')
  @SelfOrRoles('id', Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  findOne(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeesService.findOne(id, caller, caller.organizationId);
  }

  @Patch(':id')
  @SelfOrRoles('id', Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  update(
    @Param('id') id: string,
    @Body() dto: UpdateEmployeeDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeesService.update(id, dto, caller, caller.organizationId);
  }

  @Patch(':id/deactivate')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  deactivate(
    @Param('id') id: string,
    @Body() dto: DeactivateEmployeeDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeesService.deactivate(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  // Moves everyone who reports to this manager (primary or additional) to a replacement in one step - used when a manager
  // resigns, before their offboarding completes.
  @Post(':id/reassign-reports')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  reassignReports(
    @Param('id') id: string,
    @Body() dto: ReassignReportsDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeesService.reassignAllReports(id, dto.newManagerId, caller, caller.organizationId);
  }

  // A one-time password for someone with no email to receive a link, shown once to HR / Admin.
  @Post(':id/reset-password')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  resetPassword(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeesService.resetPassword(id, caller, caller.organizationId);
  }

  @Post(':id/resend-credentials')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  resendCredentials(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeesService.resendCredentials(id, caller.organizationId);
  }

  // The full PAN / Aadhaar / UAN / bank account number (masked everywhere else), for the eye button. Self or HR/Admin;
  // audited.
  @Get(':id/personal-data/sensitive')
  revealSensitive(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeeProfileService.revealSensitive(
      id,
      caller,
      caller.organizationId,
    );
  }

  @Patch(':id/personal-data')
  updatePersonalData(
    @Param('id') id: string,
    @Body() dto: UpdatePersonalDataDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.updatePersonalData(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  // One employee's profile completeness and what is missing (the employee themselves, or HR/Admin).
  @Get(':id/profile-score')
  profileScore(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeeProfileService.profileScore(id, caller, caller.organizationId);
  }

  @Get(':id/full-profile')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  async getFullProfile(@Param('id') id: string, @CurrentUser() caller: Caller) {
    const profile = await this.employeeProfileService.getFullProfile(
      id,
      caller,
      caller.organizationId,
    );
    // The shift attendance applies to this person, shown under Department.
    return { ...profile, shift: await this.employeesService.shiftOf(id, caller.organizationId) };
  }

  @Get(':id/role-history')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  getRoleHistory(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeeProfileService.getRoleHistory(
      id,
      caller.organizationId,
    );
  }

  @Get(':id/movements')
  @SelfOrRoles('id', Role.ADMIN, Role.HR)
  getMovements(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeeProfileService.getMovements(id, caller.organizationId);
  }

  @Get(':id/employment-status-history')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  getEmploymentStatusHistory(
    @Param('id') id: string,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.getEmploymentStatusHistory(
      id,
      caller.organizationId,
    );
  }

  @Patch(':id/probation-decision')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  probationDecision(
    @Param('id') id: string,
    @Body() dto: ProbationDecisionDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.probationDecision(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Get(':id/documents')
  listDocuments(
    @Param('id') id: string,
    @Query('category') category: EmployeeDocumentCategory | undefined,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.listDocuments(
      id,
      caller,
      caller.organizationId,
      category,
    );
  }

  @Post(':id/documents')
  addDocument(
    @Param('id') id: string,
    @Body() dto: CreateEmployeeDocumentDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.addDocument(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Delete(':id/documents/:docId')
  removeDocument(
    @Param('id') id: string,
    @Param('docId') docId: string,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.removeDocument(
      id,
      docId,
      caller,
      caller.organizationId,
    );
  }

  // The "Visible to employee" tick on an uploaded letter.
  @Patch(':id/documents/:docId/visibility')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  setDocumentVisibility(
    @Param('id') id: string,
    @Param('docId') docId: string,
    @Body() dto: SetDocumentVisibilityDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.setDocumentVisibility(
      id,
      docId,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Patch(':id/documents/:docId/review')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  reviewDocument(
    @Param('id') id: string,
    @Param('docId') docId: string,
    @Body() dto: ReviewEmployeeDocumentDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.reviewDocument(
      id,
      docId,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Get(':id/assets')
  listAssets(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.employeeProfileService.listAssets(
      id,
      caller,
      caller.organizationId,
    );
  }

  @Post(':id/assets')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  allocateAsset(
    @Param('id') id: string,
    @Body() dto: CreateEmployeeAssetDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.allocateAsset(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Patch(':id/assets/:assetId')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  updateAssetStatus(
    @Param('id') id: string,
    @Param('assetId') assetId: string,
    @Body() dto: UpdateEmployeeAssetDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.updateAssetStatus(
      id,
      assetId,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Delete(':id/assets/:assetId')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  removeAsset(
    @Param('id') id: string,
    @Param('assetId') assetId: string,
    @CurrentUser() caller: Caller,
  ) {
    return this.employeeProfileService.removeAsset(
      id,
      assetId,
      caller,
      caller.organizationId,
    );
  }
}
