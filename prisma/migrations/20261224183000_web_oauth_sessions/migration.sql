-- CreateTable
CREATE TABLE "WebOAuthAttempt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "stateDigest" TEXT NOT NULL,
    "attemptCookieDigest" TEXT NOT NULL,
    "digestKeyId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'login',
    "initiatingSessionId" TEXT,
    "initiatingUserId" TEXT,
    "returnTo" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "consumedAt" DATETIME
);

-- CreateTable
CREATE TABLE "WebSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "discordUserId" TEXT NOT NULL,
    "discordUsername" TEXT,
    "discordGlobalName" TEXT,
    "discordAvatar" TEXT,
    "secretDigest" TEXT NOT NULL,
    "digestKeyId" TEXT NOT NULL,
    "csrfVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idleExpiresAt" DATETIME NOT NULL,
    "absoluteExpiresAt" DATETIME NOT NULL,
    "recentAuthAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "revokedReason" TEXT,
    "deviceLabel" TEXT,
    "lastUsedIp" TEXT
);

-- CreateTable
CREATE TABLE "WebBearerToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "parentSessionId" TEXT NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "secretDigest" TEXT NOT NULL,
    "digestKeyId" TEXT NOT NULL,
    "audience" TEXT NOT NULL DEFAULT 'purrmission-web',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "lastUsedAt" DATETIME,
    "revokedAt" DATETIME,
    "revokedReason" TEXT,
    CONSTRAINT "WebBearerToken_parentSessionId_fkey" FOREIGN KEY ("parentSessionId") REFERENCES "WebSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "WebOAuthAttempt_stateDigest_key" ON "WebOAuthAttempt"("stateDigest");

-- CreateIndex
CREATE UNIQUE INDEX "WebOAuthAttempt_attemptCookieDigest_key" ON "WebOAuthAttempt"("attemptCookieDigest");

-- CreateIndex
CREATE INDEX "WebOAuthAttempt_expiresAt_idx" ON "WebOAuthAttempt"("expiresAt");

-- CreateIndex
CREATE INDEX "WebOAuthAttempt_consumedAt_idx" ON "WebOAuthAttempt"("consumedAt");

-- CreateIndex
CREATE INDEX "WebOAuthAttempt_initiatingSessionId_idx" ON "WebOAuthAttempt"("initiatingSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "WebSession_secretDigest_key" ON "WebSession"("secretDigest");

-- CreateIndex
CREATE INDEX "WebSession_discordUserId_idx" ON "WebSession"("discordUserId");

-- CreateIndex
CREATE INDEX "WebSession_idleExpiresAt_idx" ON "WebSession"("idleExpiresAt");

-- CreateIndex
CREATE INDEX "WebSession_absoluteExpiresAt_idx" ON "WebSession"("absoluteExpiresAt");

-- CreateIndex
CREATE INDEX "WebSession_revokedAt_idx" ON "WebSession"("revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebBearerToken_secretDigest_key" ON "WebBearerToken"("secretDigest");

-- CreateIndex
CREATE INDEX "WebBearerToken_parentSessionId_idx" ON "WebBearerToken"("parentSessionId");

-- CreateIndex
CREATE INDEX "WebBearerToken_discordUserId_idx" ON "WebBearerToken"("discordUserId");

-- CreateIndex
CREATE INDEX "WebBearerToken_expiresAt_idx" ON "WebBearerToken"("expiresAt");

-- CreateIndex
CREATE INDEX "WebBearerToken_revokedAt_idx" ON "WebBearerToken"("revokedAt");
