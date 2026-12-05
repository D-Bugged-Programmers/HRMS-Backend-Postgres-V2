// Purpose: API for uploading past months' payslips from a salary sheet. Admin only.
import { Body, Controller, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, User } from '@prisma/client';
import { PayrollHistoryService } from './payroll-history.service';
import { PayrollHistoryImportDto, PayrollHistoryQueryDto } from './dto/payroll-history.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

type Caller = Omit<User, 'password'>;

@ApiTags('payroll')
@ApiBearerAuth('access-token')
@Controller('payroll-history')
@Roles(Role.ADMIN)
@UseGuards(RolesGuard)
export class PayrollHistoryController {
  constructor(private readonly service: PayrollHistoryService) {}

  @Post('import')
  import(@Body() dto: PayrollHistoryImportDto, @Query() q: PayrollHistoryQueryDto, @CurrentUser() c: Caller) {
    return this.service.importRows(dto, q.month, q.year, c, c.organizationId);
  }
}
