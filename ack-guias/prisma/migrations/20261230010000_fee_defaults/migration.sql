-- Andres set the company defaults: AWB fee $50 and UN fee $100. AES stays $35.
-- Only the previous placeholder of $0 is raised, so a fee already edited in Costs is left as it is.
INSERT INTO "AcctSetting" ("key", "value", "updatedAt") VALUES ('defaultAwbFee', 50, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET "value" = 50, "updatedAt" = CURRENT_TIMESTAMP
WHERE "AcctSetting"."value" = 0;

INSERT INTO "AcctSetting" ("key", "value", "updatedAt") VALUES ('unFee', 100, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET "value" = 100, "updatedAt" = CURRENT_TIMESTAMP
WHERE "AcctSetting"."value" = 0;

INSERT INTO "AcctSetting" ("key", "value", "updatedAt") VALUES ('aesFee', 35, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
