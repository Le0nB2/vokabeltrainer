import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "@/lib/prisma";
import {
  getModelHierarchy,
  getStoredAiModels,
  fetchAndPersistGoogleModels,
  isSuitableModel,
  getModelTier,
  getHeuristicModelTier,
  isPaidModel,
  isFreeModel,
  probeModelTier,
  classifyProbeError,
  MODEL_PROBE_TTL_MS,
} from "@/lib/services/ai-models";

describe("ai-models service", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("getModelHierarchy", () => {
    it("returns user selected model followed by fallbacks without duplicates", async () => {
      vi.spyOn(prisma.settings, "findUnique").mockResolvedValueOnce({
        id: "default",
        selectedModel: "gemini-3.8-flash",
      } as any);

      const models = await getModelHierarchy();
      expect(models).toEqual([
        "gemini-3.8-flash",
        "gemini-flash-lite-latest",
      ]);
    });

    it("does not duplicate if selectedModel is already a fallback", async () => {
      vi.spyOn(prisma.settings, "findUnique").mockResolvedValueOnce({
        id: "default",
        selectedModel: "gemini-flash-lite-latest",
      } as any);

      const models = await getModelHierarchy();
      expect(models).toEqual([
        "gemini-flash-lite-latest",
      ]);
    });

    it("handles db errors gracefully and returns default fallbacks", async () => {
      vi.spyOn(prisma.settings, "findUnique").mockRejectedValueOnce(
        new Error("DB error")
      );

      const models = await getModelHierarchy();
      expect(models).toEqual([
        "gemini-4-hydrogen",
        "gemini-flash-lite-latest",
      ]);
    });
  });

  describe("getStoredAiModels", () => {
    it("returns default fallback list when no models in DB", async () => {
      vi.spyOn(prisma.aiModel, "findMany").mockResolvedValueOnce([]);

      const models = await getStoredAiModels();
      expect(models.length).toBeGreaterThanOrEqual(1);
      expect(models[0].id).toBe("gemini-4-hydrogen");
      expect(models[0].tier).toBe("free");
      expect(models[1].id).toBe("gemini-flash-lite-latest");
      expect(models[1].tier).toBe("free");
    });

    it("returns stored models when available in DB", async () => {
      vi.spyOn(prisma.aiModel, "findMany").mockResolvedValueOnce([
        {
          id: "gemini-3.8-flash",
          name: "models/gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          description: "Schnelles Modell",
          provider: "gemini",
          tier: "free",
          tierSource: "heuristic",
          lastCheckedAt: null,
          lastCheckError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any);

      const models = await getStoredAiModels();
      expect(models).toEqual([
        {
          id: "gemini-3.8-flash",
          name: "models/gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          description: "Schnelles Modell",
          tier: "free",
          tierSource: "heuristic",
          lastCheckedAt: null,
          lastCheckError: null,
        },
      ]);
    });
  });

  describe("fetchAndPersistGoogleModels", () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = { ...originalEnv };
    });

    it("returns error if no GEMINI_API_KEY is configured", async () => {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GEMINI_API_KEYS;

      const res = await fetchAndPersistGoogleModels();
      expect(res.success).toBe(false);
      expect(res.error).toContain("Kein GEMINI_API_KEY");
    });

    it("fetches, filters, and stores valid Gemini models in database", async () => {
      vi.spyOn(prisma.aiModel, "findMany").mockResolvedValueOnce([]);
      vi.spyOn(prisma, "$transaction").mockImplementation(async (cb: any) => {
        return cb(prisma);
      });
      vi.spyOn(prisma.aiModel, "deleteMany").mockResolvedValueOnce({ count: 0 });
      vi.spyOn(prisma.aiModel, "upsert").mockResolvedValue({ id: "gemini-3.5-flash" } as any);
      vi.spyOn(prisma.apiUsageLog, "create").mockResolvedValue({ id: "log-1" } as any);

      const mockAiClient = {
        models: {
          list: async function* () {
            yield {
              name: "models/gemini-3.5-flash",
              displayName: "Gemini 3.5 Flash",
              supportedActions: ["generateContent"],
              description: "Fast model",
            };
            yield {
              name: "models/gemini-3.8-flash-tts",
              displayName: "Gemini 3.8 Flash TTS",
              supportedActions: ["generateContent"],
              description: "TTS model (should be filtered out)",
            };
            yield {
              name: "models/text-embedding-004",
              displayName: "Text Embedding",
              supportedActions: ["embedContent"],
              description: "Embedding (should be filtered out)",
            };
          },
        },
      };

      const res = await fetchAndPersistGoogleModels(mockAiClient);
      expect(res.success).toBe(true);
      expect(res.count).toBe(1);
      expect(prisma.aiModel.deleteMany).toHaveBeenCalled();
      expect(prisma.aiModel.upsert).toHaveBeenCalledWith({
        where: { id: "gemini-3.5-flash" },
        update: {
          name: "models/gemini-3.5-flash",
          displayName: "Gemini 3.5 Flash",
          description: "Fast model",
          provider: "gemini",
          tier: "free",
          tierSource: "heuristic",
          lastCheckedAt: expect.any(Date),
          lastCheckError: null,
        },
        create: {
          id: "gemini-3.5-flash",
          name: "models/gemini-3.5-flash",
          displayName: "Gemini 3.5 Flash",
          description: "Fast model",
          provider: "gemini",
          tier: "free",
          tierSource: "heuristic",
          lastCheckedAt: expect.any(Date),
          lastCheckError: null,
        },
      });
      expect(prisma.apiUsageLog.create).toHaveBeenCalledWith({
        data: {
          apiKeyIndex: 1,
          isSuccess: true,
          endpoint: "models",
        },
      });
    });

    it("re-probes unknown models and respects fresh cache unless forceReprobe is true", async () => {
      const freshDate = new Date(Date.now() - MODEL_PROBE_TTL_MS / 2);
      const generateContentMock = vi.fn().mockResolvedValue({ text: "ok" });
      vi.spyOn(prisma, "$transaction").mockImplementation(async (cb: any) => cb(prisma));
      vi.spyOn(prisma.aiModel, "deleteMany").mockResolvedValue({ count: 0 });
      vi.spyOn(prisma.aiModel, "upsert").mockResolvedValue({ id: "gemini-4-xenon" } as any);
      vi.spyOn(prisma.apiUsageLog, "create").mockResolvedValue({ id: "log-1" } as any);

      const mockClient = {
        models: {
          list: async function* () {
            yield {
              name: "models/gemini-4-xenon",
              displayName: "Gemini 4 Xenon",
              supportedActions: ["generateContent"],
              description: "New model",
            };
          },
          generateContent: generateContentMock,
        },
      };

      // 1. Fresh cached model should NOT be re-probed
      vi.spyOn(prisma.aiModel, "findMany").mockResolvedValueOnce([
        {
          id: "gemini-4-xenon",
          tier: "free",
          tierSource: "probe",
          lastCheckedAt: freshDate,
          lastCheckError: null,
        },
      ] as any);
      await fetchAndPersistGoogleModels(mockClient);
      expect(generateContentMock).not.toHaveBeenCalled();

      // 2. With forceReprobe: true, it IS re-probed
      vi.spyOn(prisma.aiModel, "findMany").mockResolvedValueOnce([
        {
          id: "gemini-4-xenon",
          tier: "paid",
          tierSource: "probe",
          lastCheckedAt: freshDate,
          lastCheckError: "quota_limit_zero",
        },
      ] as any);
      await fetchAndPersistGoogleModels(mockClient, { forceReprobe: true });
      expect(generateContentMock).toHaveBeenCalledTimes(1);
    });

    it("logs error to apiUsageLog when client call fails", async () => {
      vi.spyOn(prisma.apiUsageLog, "create").mockResolvedValue({ id: "log-err" } as any);

      const failingAiClient = {
        models: {
          list: async () => {
            throw new Error("Quota exceeded");
          },
        },
      };

      const res = await fetchAndPersistGoogleModels(failingAiClient);
      expect(res.success).toBe(false);
      expect(res.error).toContain("Quota exceeded");
      expect(prisma.apiUsageLog.create).toHaveBeenCalledWith({
        data: {
          apiKeyIndex: 1,
          isSuccess: false,
          endpoint: "models",
        },
      });
    });
  });

  describe("isSuitableModel", () => {
    it("accepts valid active Gemini text & vision models", () => {
      expect(isSuitableModel("gemini-3.5-flash-lite")).toBe(true);
      expect(isSuitableModel("gemini-3.8-flash")).toBe(true);
      expect(isSuitableModel("gemini-3.1-pro-preview")).toBe(true);
      expect(isSuitableModel("gemini-flash-latest")).toBe(true);
    });

    it("rejects non-gemini, deprecated, or specialized models", () => {
      // Deprecated versions
      expect(isSuitableModel("gemini-1.5-flash")).toBe(false);
      expect(isSuitableModel("gemini-2.5-flash")).toBe(false);
      expect(isSuitableModel("gemini-2.5-pro")).toBe(false);
      // Non-gemini
      expect(isSuitableModel("text-embedding-004")).toBe(false);
      expect(isSuitableModel("gemma-4-31b-it")).toBe(false);
      // Specialized non-general LLMs
      expect(isSuitableModel("gemini-3.8-flash-tts")).toBe(false);
      expect(isSuitableModel("gemini-3.1-flash-image")).toBe(false);
      expect(isSuitableModel("gemini-omni-flash-preview")).toBe(false);
      expect(isSuitableModel("gemini-4-argon")).toBe(false);
      expect(isSuitableModel("gemini-nano-banana-2.1")).toBe(false);
      expect(isSuitableModel("gemini-robotics-er-2-preview")).toBe(false);
    });
  });

  describe("getModelTier and Tier Classification", () => {
    it("classifies Neon, Carbon, Argon, Pro, and Deep Research models as paid", () => {
      expect(getModelTier("gemini-4-neon")).toBe("paid");
      expect(getModelTier("gemini-neon-preview")).toBe("paid");
      expect(getModelTier("gemini-3.1-pro-preview")).toBe("paid");
      expect(getModelTier("gemini-pro-latest")).toBe("paid");
      expect(getModelTier("gemini-4-pro")).toBe("paid");
      expect(getModelTier("gemini-4-carbon")).toBe("paid");
      expect(getModelTier("gemini-4-argon")).toBe("paid");
      expect(getModelTier("deep-research")).toBe("paid");
      expect(isPaidModel("gemini-4-neon")).toBe(true);
      expect(isFreeModel("gemini-4-neon")).toBe(false);
    });

    it("classifies Helium, Hydrogen, Flash, and Flash-Lite models as free tier", () => {
      expect(getModelTier("gemini-helium")).toBe("free");
      expect(getModelTier("gemini-4-helium")).toBe("free");
      expect(getHeuristicModelTier("gemini-helium", "Gemini Helium")).toBe("free");
      expect(getModelTier("gemini-4-hydrogen")).toBe("free");
      expect(getModelTier("gemini-3.5-flash-lite")).toBe("free");
      expect(getModelTier("gemini-3.1-flash-lite")).toBe("free");
      expect(getModelTier("gemini-3.8-flash")).toBe("free");
      expect(getModelTier("gemini-flash-latest")).toBe("free");
      expect(isFreeModel("gemini-helium")).toBe(true);
      expect(isFreeModel("gemini-4-hydrogen")).toBe(true);
      expect(isPaidModel("gemini-4-hydrogen")).toBe(false);
    });

    it("defaults unknown models to paid as safe fallback to protect against quota exhaustion", () => {
      expect(getHeuristicModelTier("gemini-4-xenon")).toBe("unknown");
      expect(getModelTier("gemini-4-xenon")).toBe("paid");
      expect(getModelTier("gemini-5-frontier")).toBe("paid");
    });

    it("classifyProbeError only returns paid on explicit quota limit: 0", () => {
      expect(
        classifyProbeError({
          status: 429,
          message: "Quota exceeded for metric: generate_content_free_tier_requests, limit: 0",
        })
      ).toEqual({ tier: "paid", lastCheckError: "quota_limit_zero" });

      expect(
        classifyProbeError({
          status: 429,
          message: "Too many requests, please retry in 10s",
        })
      ).toEqual({ tier: "unknown", lastCheckError: "rate_limited" });

      expect(
        classifyProbeError({
          status: 503,
          message: "This model is currently experiencing high demand.",
        })
      ).toEqual({ tier: "unknown", lastCheckError: "overloaded" });

      expect(
        classifyProbeError(new Error("Probe timeout after 8000ms"))
      ).toEqual({ tier: "unknown", lastCheckError: "timeout" });

      expect(
        classifyProbeError(new Error("Bad request: invalid parameter"))
      ).toEqual({ tier: "unknown", lastCheckError: "error" });
    });

    it("probeModelTier probes with lightweight request and classifies free, paid, and transient errors", async () => {
      const mockSuccessClient = {
        models: {
          generateContent: vi.fn().mockResolvedValue({ text: "ok" }),
        },
      };
      const mockQuotaZeroClient = {
        models: {
          generateContent: vi.fn().mockRejectedValue({
            status: 429,
            message: "Quota limit: 0 for this model",
          }),
        },
      };
      const mockOverloadedClient = {
        models: {
          generateContent: vi.fn().mockRejectedValue({
            status: 503,
            message: "Service unavailable",
          }),
        },
      };

      const resSuccess = await probeModelTier(mockSuccessClient, "gemini-4-test");
      expect(resSuccess).toEqual({ tier: "free", lastCheckError: null });

      const resQuotaZero = await probeModelTier(mockQuotaZeroClient, "gemini-4-test");
      expect(resQuotaZero).toEqual({ tier: "paid", lastCheckError: "quota_limit_zero" });

      const resOverloaded = await probeModelTier(mockOverloadedClient, "gemini-4-test");
      expect(resOverloaded).toEqual({ tier: "unknown", lastCheckError: "overloaded" });
    });
  });
});
