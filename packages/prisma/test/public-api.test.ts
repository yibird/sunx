import { describe, expect, it } from "bun:test";
import * as prismaPkg from "../index.ts";

describe("@sunxjs/prisma public API", () => {
  it("exports the expected surface", () => {
    const keys = Object.keys(prismaPkg).sort();
    expect(keys).toEqual(
      [
        "DEFAULT_PRISMA_NAME",
        "InjectPrisma",
        "InjectTransactionHost",
        "PRISMA_EVENTS",
        "PrismaClientNotFoundError",
        "PrismaClosedError",
        "PrismaConfigurationError",
        "PrismaError",
        "PrismaModule",
        "PrismaTransactionError",
        "PrismaTransactionFinishedError",
        "PrismaTransactionHost",
        "TransactionFinishedError",
        "Transactional",
        "classifyPrismaError",
        "getPrismaToken",
        "getPrismaTransactionHostToken",
        "prismaCheck",
        "prismaErrors",
        "transactionAware",
      ].sort(),
    );
  });
});
