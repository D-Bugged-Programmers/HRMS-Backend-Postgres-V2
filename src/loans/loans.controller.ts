// Purpose: Exposes endpoints for employee loans — creation, requests, approve/reject, status updates, and
//   repayment recording/listing.
// Responsibilities: Validates DTOs and delegates all logic to LoansService.
// Important: HR/Admin can still sanction a loan directly (create, unchanged); an employee can also request
//   one for themselves (request), which sits PENDING until an HR/Admin approve()s or reject()s it — reads
//   self-scope in the service either way.
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, User } from '@prisma/client';
import { LoansService } from './loans.service';
import { CreateLoanDto } from './dto/create-loan.dto';
import { RequestLoanDto } from './dto/request-loan.dto';
import { ApproveLoanDto } from './dto/approve-loan.dto';
import { RejectLoanDto } from './dto/reject-loan.dto';
import { UpdateLoanStatusDto } from './dto/update-loan-status.dto';
import { RecordRepaymentDto } from './dto/record-repayment.dto';
import { QueryLoanDto } from './dto/query-loan.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { BulkDecisionDto, runBulk } from '../common/bulk-decision';
import { CurrentUser } from '../common/decorators/current-user.decorator';

type Caller = Omit<User, 'password'>;
import { MAX_LOAN_INTEREST_RATE, MAX_LOAN_TENURE_MONTHS } from './loan-limits';

@ApiTags('loans')
@ApiBearerAuth('access-token')
@Controller('loans')
export class LoansController {
  constructor(private readonly loansService: LoansService) {}

  @Patch('bulk-review')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulkReview(@Body() dto: BulkDecisionDto, @CurrentUser() caller: Caller) {
    // Approving a loan needs its own terms, so only rejecting is offered in bulk.
    if (dto.decision !== 'REJECTED')
      throw new BadRequestException('Loan requests are approved one at a time.');
    const reason = dto.comments?.trim() ?? '';
    if (reason.length < 10)
      throw new BadRequestException(
        'Enter the reason for rejecting (at least 10 characters) - it is shared with the employee.',
      );
    return runBulk(dto.ids, (id) =>
      this.loansService.reject(id, { reason }, caller, caller.organizationId),
    );
  }

  // The server's limits on a sanction, so a client shows the same figures it will be held to.
  @Get('limits')
  limits() {
    return {
      maxTenureMonths: MAX_LOAN_TENURE_MONTHS,
      maxInterestRate: MAX_LOAN_INTEREST_RATE,
    };
  }

  // No @Roles() — any authenticated caller (self-scoped for EMPLOYEE,
  // service-side).
  @Get()
  findAll(@Query() query: QueryLoanDto, @CurrentUser() caller: Caller) {
    return this.loansService.findAll(query, caller, caller.organizationId);
  }

  // The original release's PAYROLL_CONFIG_ROLES collapses to [ADMIN, HR], same
  // convention used throughout Payroll/Reimbursements — loans are always
  // initiated by HR/admin on an employee's behalf, not self-service.
  @Post()
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  create(@Body() dto: CreateLoanDto, @CurrentUser() caller: Caller) {
    return this.loansService.create(dto, caller, caller.organizationId);
  }

  // No @Roles() — any authenticated caller requesting for themselves
  // (employeeId is always caller.id, not taken from the body).
  @Post('request')
  request(@Body() dto: RequestLoanDto, @CurrentUser() caller: Caller) {
    return this.loansService.request(dto, caller, caller.organizationId);
  }

  @Patch(':id/approve')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  approve(
    @Param('id') id: string,
    @Body() dto: ApproveLoanDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.loansService.approve(id, dto, caller, caller.organizationId);
  }

  @Patch(':id/reject')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  reject(
    @Param('id') id: string,
    @Body() dto: RejectLoanDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.loansService.reject(id, dto, caller, caller.organizationId);
  }

  @Patch(':id/status')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateLoanStatusDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.loansService.updateStatus(
      id,
      dto,
      caller.organizationId,
      caller.id,
    );
  }

  @Post(':id/repayments')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  recordRepayment(
    @Param('id') id: string,
    @Body() dto: RecordRepaymentDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.loansService.recordRepayment(
      id,
      dto,
      caller.organizationId,
      caller.id,
    );
  }

  // No @Roles() — self-scoped inline in the service (403 if an EMPLOYEE
  // requests a loan that isn't theirs), same idiom as the payroll
  // single-payslip GET.
  @Get(':id/repayments')
  getRepayments(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.loansService.getRepayments(id, caller, caller.organizationId);
  }
}
