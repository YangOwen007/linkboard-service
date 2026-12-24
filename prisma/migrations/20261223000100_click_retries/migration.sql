-- PostgreSQL allows repeated NULLs, so existing and unkeyed clicks still count separately.
ALTER TABLE "ClickEvent" ADD COLUMN "eventKey" UUID;
CREATE UNIQUE INDEX "ClickEvent_linkId_eventKey_key" ON "ClickEvent"("linkId", "eventKey");
