-- The company's own comp-off switch (Organization Settings). On by default, so nothing changes until switched off.
ALTER TABLE "organizations" ADD COLUMN "enableCompOff" BOOLEAN NOT NULL DEFAULT true;
