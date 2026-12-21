import { BadRequestException } from '@nestjs/common';
import { EmailDomainService } from './email-domain.service';

describe('EmailDomainService.startVerification', () => {
  const build = () => {
    const updateMany = jest.fn();
    const service = new EmailDomainService({
      organization: { updateMany, findFirst: jest.fn() },
    } as never);
    return { service, updateMany };
  };

  it('refuses a free-mail address, whose DNS the company cannot change', async () => {
    const { service, updateMany } = build();
    await expect(service.startVerification('org', 'hr@gmail.com')).rejects.toThrow(
      BadRequestException,
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('accepts an address on the company domain', async () => {
    const { service, updateMany } = build();
    await service.startVerification('org', 'hr@acme.in');
    expect(updateMany).toHaveBeenCalled();
  });
});
