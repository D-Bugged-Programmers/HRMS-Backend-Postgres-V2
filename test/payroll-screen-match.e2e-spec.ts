import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { Prisma } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

interface AuthBody {
  accessToken: string;
}
interface EmployeeCreateBody {
  employee: { id: string };
}
interface Line {
  code: string;
  amount: number;
}
interface RunBody {
  payrolls: Array<{
    id: string;
    earnings: Line[];
    deductions: Line[];
    grossSalary: number;
    netPay: number;
    attendanceSummary: Record<string, number>;
  }>;
  failures?: unknown[];
}

const PASSWORD = 'TestPass123!';

// The payslip, the salary screen, the revision history and the revision letter must state the same PF, ESI and CTC.
describe('Payroll matches the salary screen (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let organizationId: string;

  const post = (url: string) =>
    request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${adminToken}`);

  const mkEmployee = async (name: string, email: string, joining: string) => {
    const res = await post('/employees').send({
      name,
      email,
      joiningDate: joining,
    });
    expect(res.status).toBe(201);
    return (res.body as EmployeeCreateBody).employee.id;
  };
  const setStructure = async (
    id: string,
    lines: Array<Record<string, unknown>>,
    effectiveFrom: string,
  ) => {
    for (const line of lines) {
      const res = await post(`/employee-salary/${id}/structure`).send({
        ...line,
        effectiveFrom,
      });
      expect(res.status).toBe(201);
    }
  };
  const fillAttendance = async (
    id: string,
    year: number,
    month: number,
    opts: { skip?: number[]; status?: 'PRESENT' | 'ABSENT' } = {},
  ) => {
    const days = new Date(year, month, 0).getDate();
    const rows: Prisma.AttendanceCreateManyInput[] = [];
    for (let d = 1; d <= days; d++) {
      if (opts.skip?.includes(d)) continue;
      rows.push({
        organizationId,
        employeeId: id,
        date: `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        status: opts.status ?? ('PRESENT' as const),
        source: 'FACE_API' as const,
      });
    }
    await prisma.attendance.createMany({ data: rows });
  };
  const calculate = async (id: string, month: number, year: number) => {
    const res = await post('/payroll/calculate').send({
      month,
      year,
      employeeId: id,
    });
    expect(res.status).toBe(201);
    return res.body as RunBody;
  };
  const line = (rows: Line[], code: string) =>
    rows.find((r) => r.code === code)?.amount ?? 0;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    prisma = app.get(PrismaService);

    await request(app.getHttpServer()).post('/auth/register').send({
      organizationName: 'Screen Match Org',
      name: 'Founder',
      email: 'match-admin@example.test',
      password: PASSWORD,
    });
    adminToken = (
      (
        await request(app.getHttpServer())
          .post('/auth/login')
          .send({ email: 'match-admin@example.test', password: PASSWORD })
      ).body as AuthBody
    ).accessToken;
    organizationId = (
      await prisma.user.findFirstOrThrow({
        where: { email: 'match-admin@example.test' },
      })
    ).organizationId;
    // Registration seeds switched-off versions dated today; clear them so the ones below are in force.
    await prisma.statutoryConfigVersion.deleteMany({ where: { organizationId } });
    for (const [module, config] of [
      ['pf', { employeeRate: 12, employerRate: 12, epsRate: 8.33, wageCeiling: 25000, edliRate: 0, edliMaxAmount: 0, adminChargeRate: 0 }],
      ['esi', { employeeRate: 0.75, employerRate: 3.25, wageCeiling: 21000 }],
    ] as const) {
      const res = await post(`/statutory-config/${module}`).send({ config, effectiveFrom: '2026-04-01' });
      expect(res.status).toBe(201);
    }
  });

  afterAll(async () => {
    // Background work started by the last requests (attendance recalculation after a punch) can still be writing:
    // wait for it to settle, and retry if the clean-up collides with it.
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await prisma.$executeRawUnsafe(
          'TRUNCATE TABLE "organizations" RESTART IDENTITY CASCADE',
        );
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    }
    await app.close();
  });

  const get = async (url: string) =>
    (await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${adminToken}`).expect(200)).body;

  const employeeOn = async (name: string, email: string, lines: Array<Record<string, unknown>>) => {
    const id = await mkEmployee(name, email, '2025-04-01');
    await setStructure(id, lines, '2026-04-01');
    await fillAttendance(id, 2026, 4);
    return id;
  };
  const screenLines = async (id: string) =>
    ((await get(`/payroll/employer-cost?employeeId=${id}`)) as Array<{ employeeLines: Line[] }>)[0].employeeLines;

  it('ignores a stale fixed PF amount, so the payslip shows what the salary screen shows', async () => {
    const id = await employeeOn('Stale PF', 'match-pf@example.test', [
      { componentCode: 'BASIC', fixedAmount: 70000 },
      { componentCode: 'PF', valueType: 'FIXED', fixedAmount: 1800 },
    ]);
    const run = (await calculate(id, 4, 2026)).payrolls[0];
    expect(line(await screenLines(id), 'PF')).toBe(3000);
    expect(line(run.deductions, 'PF')).toBe(3000);

    const history = (await get(`/payroll/employer-cost/history?employeeId=${id}`)) as Array<{ effectiveFrom: string; employerMonthly: number }>;
    expect(history).toEqual([expect.objectContaining({ effectiveFrom: '2026-04-01', employerMonthly: 3000 })]);

    // Basic 70,000 + HRA 28,000 = 11,76,000 a year, plus the company PF of 36,000.
    const letter = (await get(`/employees/${id}/letters/incrementLetter/content`)) as { body: string };
    expect(letter.body).toContain('12,12,000');
  });

  it('ignores an employer-rate ESI amount saved on the employee line', async () => {
    const id = await employeeOn('Stale ESI', 'match-esi@example.test', [
      { componentCode: 'BASIC', fixedAmount: 10000 },
      { componentCode: 'ESI', valueType: 'FIXED', fixedAmount: 455 },
    ]);
    const run = (await calculate(id, 4, 2026)).payrolls[0];
    const onScreen = line(await screenLines(id), 'ESI');
    expect(onScreen).toBeGreaterThan(0);
    expect(onScreen).toBeLessThan(455);
    expect(line(run.deductions, 'ESI')).toBe(onScreen);
  });

  it('keeps PF switched off for an employee switched off', async () => {
    const id = await employeeOn('No PF', 'match-nopf@example.test', [
      { componentCode: 'BASIC', fixedAmount: 70000 },
      { componentCode: 'PF', valueType: 'FIXED', fixedAmount: 1800, isEnabled: false },
    ]);
    const run = (await calculate(id, 4, 2026)).payrolls[0];
    expect(line(run.deductions, 'PF')).toBe(0);
  });

  it('states a year of Professional Tax with the higher February amount', async () => {
    await post('/statutory-config/pt')
      .send({ config: { slabs: [{ upTo: null, amount: 200, februaryAmount: 300 }] }, effectiveFrom: '2026-04-01' })
      .expect(201);
    const id = await employeeOn('Yearly PT', 'match-pt@example.test', [{ componentCode: 'BASIC', fixedAmount: 30000 }]);
    const pt = (await screenLines(id)).find((l) => l.code === 'PT') as Line & { annual?: number };
    expect(pt.amount).toBe(200);
    expect(pt.annual).toBe(2500);
  });

  it('warns in the salary builder about a statutory change scheduled for later', async () => {
    const preview = async () =>
      (await post('/payroll/structure-preview').send({ mode: 'CTC', annualCtc: 600000 }).expect(201)).body as { warnings: string[] };
    expect((await preview()).warnings.join(' ')).not.toContain('settings change');
    await post('/statutory-config/pt')
      .send({ config: { slabs: [{ upTo: null, amount: 200 }] }, effectiveFrom: '2099-01-01' })
      .expect(201);
    expect((await preview()).warnings.join(' ')).toContain('Professional Tax settings change on 01-01-2099');
  });

  // What the mobile app reads for its "Not applicable" lines.
  it('lists PF / ESI as not applicable on employer-cost/me only for the schemes the company has on', async () => {
    type Mine = { employeeLines: Line[]; notApplicableLines: Array<{ code: string; employer: boolean }> };
    // The caller's own structure: a Basic above the ESI wage limit.
    const me = (await prisma.user.findFirstOrThrow({ where: { email: 'match-admin@example.test' } })).id;
    await setStructure(me, [{ componentCode: 'BASIC', fixedAmount: 70000 }], '2026-04-01');
    const mine = async () => (await get('/payroll/employer-cost/me')) as Mine;
    const codes = (m: Mine) => m.notApplicableLines.map((l) => `${l.code}:${l.employer}`).sort();

    const above = await mine();
    expect(codes(above)).toEqual(['ESI:false', 'ESI_EMPLOYER:true']);
    expect(above.employeeLines.map((l) => l.code)).toContain('PF');

    // Switched off for the company: no ESI line at all.
    await post('/statutory-config/esi')
      .send({ config: { employeeRate: 0.75, employerRate: 3.25, wageCeiling: 21000 }, isEnabled: false, effectiveFrom: '2026-05-01' })
      .expect(201);
    expect(codes(await mine())).toEqual([]);
  });
});
