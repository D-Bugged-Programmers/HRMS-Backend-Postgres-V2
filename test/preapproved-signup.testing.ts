import { AuthService } from '../src/auth/auth.service';

// Self-registration now waits for a Super Admin's approval and an e-mail confirmation. The specs register an
// organisation and sign straight in, so for them a sign-up is pre-approved and needs no confirmation.
export function preApproveSignups(): void {
  process.env.REQUIRE_EMAIL_VERIFICATION = 'false';
  const original = AuthService.prototype.register;
  AuthService.prototype.register = function (this: AuthService, dto) {
    return original.call(this, dto, { preApproved: true });
  };
}
