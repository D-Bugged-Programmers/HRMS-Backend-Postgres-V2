// Purpose: /roster - an employee reads their own published roster; managers, HR and Admin plan and publish it for the people they look after.
import { Body, Controller, Delete, Get, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, User } from '@prisma/client';
import { RosterService } from './roster.service';
import { ClearRosterQueryDto, PublishRosterDto, RosterRangeQueryDto, SaveRosterDto } from './dto/roster.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

type Caller = Omit<User, 'password'>;

@ApiTags('roster')
@ApiBearerAuth('access-token')
@Controller('roster')
export class RosterController {
  constructor(private readonly service: RosterService) {}

  // Any signed-in person: their own published roster only.
  @Get('mine')
  mine(@Query() q: RosterRangeQueryDto, @CurrentUser() caller: Caller) {
    return this.service.mine(caller, q.from, q.to);
  }

  @Get()
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  team(@Query() q: RosterRangeQueryDto, @CurrentUser() caller: Caller) {
    return this.service.team(caller, q.from, q.to, q.employeeId);
  }

  @Put()
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  save(@Body() dto: SaveRosterDto, @CurrentUser() caller: Caller) {
    return this.service.save(caller, dto.entries);
  }

  @Post('publish')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  publish(@Body() dto: PublishRosterDto, @CurrentUser() caller: Caller) {
    return this.service.publish(caller, dto.from, dto.to, dto.employeeIds);
  }

  @Delete()
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER)
  @UseGuards(RolesGuard)
  clear(@Query() q: ClearRosterQueryDto, @CurrentUser() caller: Caller) {
    return this.service.clear(caller, q.employeeId, q.date);
  }
}
