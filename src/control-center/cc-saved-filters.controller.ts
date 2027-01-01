// Purpose: /api/v1/saved-filters - named list filters a Control Center admin keeps for a page (for example "Overdue invoices").
// Important: each admin only ever sees and changes their own. Any signed-in admin may use it, so there is no role check.
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { CcAuthGuard, type CcRequest } from './cc-auth.guard';

const MAX_PER_PAGE = 20;
const PAGE_OK = /^\/[a-z0-9\-/]{0,80}$/;

@Public()
@UseGuards(CcAuthGuard)
@Controller('api/v1')
export class CcSavedFiltersController {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ExtendedPrismaClient) {}

  private adminId(req: CcRequest): string {
    const id = req.superAdmin?.id;
    if (!id) throw new BadRequestException('Not signed in.');
    return id;
  }

  @Get('saved-filters')
  async list(@Req() req: CcRequest, @Query('page') page?: string) {
    if (!page || !PAGE_OK.test(page)) throw new BadRequestException('Tell me which page.');
    const rows = await this.prisma.ccSavedFilter.findMany({ where: { adminId: this.adminId(req), page }, orderBy: { name: 'asc' } });
    return rows.map((r) => ({ id: r.id, page: r.page, name: r.name, query: r.query }));
  }

  @Post('saved-filters')
  async create(@Req() req: CcRequest, @Body() b: { page?: string; name?: string; query?: string }) {
    const adminId = this.adminId(req);
    const page = String(b?.page ?? '');
    const name = String(b?.name ?? '').trim();
    const query = String(b?.query ?? '').replace(/^\?/, '');
    if (!PAGE_OK.test(page)) throw new BadRequestException('Unknown page.');
    if (name.length < 1 || name.length > 60) throw new BadRequestException('Give the filter a name up to 60 characters.');
    if (!query || query.length > 500) throw new BadRequestException('There is nothing to save: set a filter first.');
    if ((await this.prisma.ccSavedFilter.count({ where: { adminId, page } })) >= MAX_PER_PAGE) throw new ConflictException(`You can keep up to ${MAX_PER_PAGE} saved filters per page.`);
    if (await this.prisma.ccSavedFilter.findUnique({ where: { adminId_page_name: { adminId, page, name } } })) throw new ConflictException('You already have a filter with this name.');
    const r = await this.prisma.ccSavedFilter.create({ data: { adminId, page, name, query } });
    return { id: r.id, page: r.page, name: r.name, query: r.query };
  }

  @Delete('saved-filters/:id') @HttpCode(204)
  async remove(@Req() req: CcRequest, @Param('id') id: string) {
    const { count } = await this.prisma.ccSavedFilter.deleteMany({ where: { id, adminId: this.adminId(req) } });
    if (!count) throw new NotFoundException('Saved filter not found.');
  }
}
