BEGIN;

CREATE TYPE "GstRegistrationType" AS ENUM (
    'REGULAR',
    'COMPOSITION',
    'UNREGISTERED',
    'SEZ',
    'GOVERNMENT',
    'OTHER'
);

ALTER TABLE "Customer"
    ADD COLUMN "gstRegistrationType" "GstRegistrationType",
    ADD COLUMN "stateCode" VARCHAR(2);

ALTER TABLE "Supplier"
    ADD COLUMN "gstRegistrationType" "GstRegistrationType",
    ADD COLUMN "stateCode" VARCHAR(2);

COMMIT;
