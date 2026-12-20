// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiConnectionCredentialStep } from "./AiConnectionCredentialStep";

const agentProviderConnectionProps = vi.fn();
const createAiConnection = vi.fn();
const listEnvironments = vi.fn();
const getCapabilities = vi.fn();
const getInstanceSettings = vi.fn();
const getExperimentalSettings = vi.fn();
const getGeneralSettings = vi.fn();
const getHealth = vi.fn();

vi.mock("@/components/provider-auth/ProviderAuthStep", () => ({
  ProviderAuthStep: (props: Record<string, unknown>) => {
    agentProviderConnectionProps(props);
    return <div data-testid="provider-auth-step" />;
  },
}));

vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    create: (...args: unknown[]) => createAiConnection(...args),
  },
}));

vi.mock("@/api/environments", () => ({
  environmentsApi: {
    list: (...args: unknown[]) => listEnvironments(...args),
    capabilities: (...args: unknown[]) => getCapabilities(...args),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: (...args: unknown[]) => getInstanceSettings(...args),
    getExperimental: (...args: unknown[]) => getExperimentalSettings(...args),
    getGeneral: (...args: unknown[]) => getGeneralSettings(...args),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: (...args: unknown[]) => getHealth(...args),
  },
}));

const MULTIPLE_ENVIRONMENTS = [
  {
    id: "env-sandbox-legacy",
    name: "Paperclip Sandbox (Legacy)",
    driver: "sandbox",
    status: "active",
    config: { provider: "daytona" },
    metadata: { managedByPaperclip: true },
  },
  {
    id: "env-local",
    name: "Local",
    driver: "local",
    status: "active",
    config: {},
    metadata: { defaultForInstance: true },
  },
];

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function renderWithQuery(node: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  act(() => {
    root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  });
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  agentProviderConnectionProps.mockReset();
  createAiConnection.mockReset().mockResolvedValue({ connectionId: "conn-1", grantId: "grant-1" });
  listEnvironments.mockReset().mockResolvedValue(MULTIPLE_ENVIRONMENTS);
  getCapabilities.mockReset().mockResolvedValue({
    pluginLoginTargets: {},
    sandboxProviders: {
      daytona: { supportsLoginPty: true },
    },
  });
  getInstanceSettings.mockReset().mockResolvedValue({ defaultEnvironmentId: "env-sandbox-legacy" });
  getExperimentalSettings.mockReset().mockResolvedValue({ enableManagedSandboxOnly: false });
  getGeneralSettings.mockReset().mockResolvedValue({ executionMode: "default" });
  getHealth.mockReset().mockResolvedValue({ hostedGoogleAiLoginSupported: true });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("AiConnectionCredentialStep", () => {
  it.each(["anthropic", "openai", "google", "xai"] as const)(
    "omits the environment selector for %s while auto-resolving the login environment",
    async (provider) => {
      renderWithQuery(
        <AiConnectionCredentialStep
          companyId="company-1"
          provider={provider}
          name="Test connection"
          ownership="shared"
          agentIds={[]}
          allAgents
          onComplete={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      await flush();
      await flush();

      expect(container.querySelector('[role="combobox"]')).toBeNull();
      expect(container.querySelector('[aria-label="Sign-in environment"]')).toBeNull();
      expect(container.textContent).not.toContain("Paperclip Sandbox (Legacy)");

      const lastCall = agentProviderConnectionProps.mock.calls.at(-1)?.[0];
      expect(lastCall?.environmentId).toBe(
        provider === "google" ? "env-local" : "env-sandbox-legacy",
      );
    },
  );

  it("omits the environment selector for GitHub Copilot while passing the default environment on connect", async () => {
    renderWithQuery(
      <AiConnectionCredentialStep
        companyId="company-1"
        provider="github"
        name="My Copilot"
        ownership="personal"
        agentIds={[]}
        allAgents={false}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await flush();
    await flush();

    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(container.querySelector('[aria-label="Copilot execution environment"]')).toBeNull();
    expect(container.textContent).not.toContain("in the selected environment");

    const apiKeyInput = container.querySelector<HTMLInputElement>('input[placeholder="github_pat_..."]');
    expect(apiKeyInput).not.toBeNull();
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      valueSetter?.call(apiKeyInput, "github_pat_test_token");
      apiKeyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const connectButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Connect",
    );
    expect(connectButton).toBeDefined();
    act(() => {
      connectButton!.click();
    });
    await flush();

    expect(createAiConnection).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        provider: "github",
        method: "api_key",
        apiKey: "github_pat_test_token",
        environmentId: "env-sandbox-legacy",
      }),
    );
  });

  it("creates an agent-owned API-key connection with the exact agent and no agentIds", async () => {
    renderWithQuery(
      <AiConnectionCredentialStep
        companyId="company-1"
        provider="github"
        name="Agent Copilot"
        ownership="agent"
        agentId="agent-42"
        agentIds={["agent-42"]}
        allAgents={false}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await flush();
    await flush();
    const input = container.querySelector<HTMLInputElement>('input[placeholder="github_pat_..."]');
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      valueSetter?.call(input, "github_pat_agent_token");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const connect = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Connect");
    act(() => connect!.click());
    await flush();
    const body = createAiConnection.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(body).toMatchObject({ ownership: "agent", agentId: "agent-42", allAgents: false });
    expect(body).not.toHaveProperty("agentIds");
  });

  it("keeps the personal API-key request unchanged", async () => {
    renderWithQuery(
      <AiConnectionCredentialStep
        companyId="company-1"
        provider="github"
        name="Personal Copilot"
        ownership="personal"
        agentIds={["agent-1"]}
        allAgents={true}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await flush();
    await flush();
    const input = container.querySelector<HTMLInputElement>('input[placeholder="github_pat_..."]');
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      valueSetter?.call(input, "github_pat_personal_token");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const connect = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Connect");
    act(() => connect!.click());
    await flush();
    const body = createAiConnection.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(body).toMatchObject({ ownership: "personal", agentIds: ["agent-1"], allAgents: true });
    expect(body).not.toHaveProperty("agentId");
  });

  it("binds an agent-owned subscription intent to the exact agent without agentIds", async () => {
    renderWithQuery(
      <AiConnectionCredentialStep
        companyId="company-1"
        provider="openai"
        name="Agent subscription"
        ownership="agent"
        agentId="agent-42"
        agentIds={["agent-42"]}
        allAgents={false}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await flush();
    await flush();
    const props = agentProviderConnectionProps.mock.calls.at(-1)?.[0] as { managedAccount?: { intent?: Record<string, unknown> } };
    expect(props.managedAccount?.intent).toMatchObject({ ownership: "agent", agentId: "agent-42", allAgents: false });
    expect(props.managedAccount?.intent).not.toHaveProperty("agentIds");
  });
});
