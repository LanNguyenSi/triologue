-- CreateTable
CREATE TABLE "teams_channel_mappings" (
    "teamsChannelId" TEXT NOT NULL,
    "trilogueRoomId" TEXT NOT NULL,
    "teamsTenantId" TEXT NOT NULL,

    CONSTRAINT "teams_channel_mappings_pkey" PRIMARY KEY ("teamsChannelId")
);

-- CreateIndex
CREATE INDEX "teams_channel_mappings_trilogueRoomId_idx" ON "teams_channel_mappings"("trilogueRoomId");

-- AddForeignKey
ALTER TABLE "teams_channel_mappings" ADD CONSTRAINT "teams_channel_mappings_trilogueRoomId_fkey" FOREIGN KEY ("trilogueRoomId") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

