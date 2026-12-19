import type {
  DnsProviderApplyRequest,
  PanelContainer,
  SftpAccessApplyRequest,
  SftpApplyResult,
  SftpStatusReport,
} from "@hosting-panel/contracts";
import type { ObservedServiceState } from "@hosting-panel/hosting-domain";
import type {
  BackupsRequest,
  BackupsResult,
  DockerExecutionResult,
  DockerExecutorPort,
  PanelContainerStatus,
  PinnedPanelContainer,
  ServiceLogLine,
  SiteDatabasesRequest,
  SiteDatabasesResult,
  SiteFilesRequest,
  SiteFilesResult,
  SiteRoutesRequest,
  SiteJobRequest,
  SiteJobResult,
  TerminalEnded,
  TerminalOpenRequest,
  TerminalOpenResult,
  TerminalReadResult,
  TerminalSessionRecord,
} from "./port.js";
import type { CertificateStatusReport } from "./acme-status.js";
import type {
  MailRelayApplyRequest,
  MailRelayStatusReport,
  MailTestRequest,
  MailTestResult,
  PanelMailRequest,
  PanelMailResult,
} from "./mail-relay.js";
import type { ManualTlsRequest, ManualTlsResult } from "./manual-tls.js";
import type { ApprovedServiceSpec } from "./spec.js";

export class Phase1DisabledDockerExecutor implements DockerExecutorPort {
  readonly isRuntimeAvailable = false;

  async deployService(_spec: ApprovedServiceSpec): Promise<DockerExecutionResult> {
    const error = new Error("Docker executor runtime is disabled in Phase 1 (HCP-SPEC-002 §1.3)");
    (error as unknown as { code: string }).code = "NOT_SUPPORTED";
    throw error;
  }

  async restartService(_serviceInstanceId: string): Promise<DockerExecutionResult> {
    const error = new Error("Docker executor runtime is disabled in Phase 1 (HCP-SPEC-002 §1.3)");
    (error as unknown as { code: string }).code = "NOT_SUPPORTED";
    throw error;
  }

  async stopService(_serviceInstanceId: string): Promise<DockerExecutionResult> {
    const error = new Error("Docker executor runtime is disabled in Phase 1 (HCP-SPEC-002 §1.3)");
    (error as unknown as { code: string }).code = "NOT_SUPPORTED";
    throw error;
  }

  async deleteService(_serviceInstanceId: string): Promise<DockerExecutionResult> {
    const error = new Error("Docker executor runtime is disabled in Phase 1 (HCP-SPEC-002 §1.3)");
    (error as unknown as { code: string }).code = "NOT_SUPPORTED";
    throw error;
  }

  async runSiteJob(_req: SiteJobRequest): Promise<SiteJobResult> {
    return this.refuse();
  }

  async purgeSite(_siteId: string): Promise<void> {
    return this.refuse();
  }

  async getServiceLogs(_serviceInstanceId: string, _tail: number): Promise<readonly ServiceLogLine[]> {
    return this.refuse();
  }

  async getPanelContainers(): Promise<readonly PanelContainerStatus[]> {
    return this.refuse();
  }

  async getPanelContainerLogs(_req: { component: PanelContainer; tail: number }): Promise<readonly ServiceLogLine[]> {
    return this.refuse();
  }

  async openTerminal(_req: TerminalOpenRequest): Promise<TerminalOpenResult> {
    return this.refuse();
  }

  async writeTerminal(_req: { sessionId: string; input: string }): Promise<void> {
    return this.refuse();
  }

  async readTerminal(_req: { sessionId: string; cursor: number }): Promise<TerminalReadResult> {
    return this.refuse();
  }

  async closeTerminal(_req: { sessionId: string }): Promise<TerminalEnded> {
    return this.refuse();
  }

  async listTerminals(): Promise<readonly TerminalSessionRecord[]> {
    return this.refuse();
  }

  async restartPanelContainer(_req: { component: PanelContainer }): Promise<{ startedAt: string | null }> {
    return this.refuse();
  }

  async applyPanelContainerPin(_component: PinnedPanelContainer): Promise<PanelContainerStatus> {
    return this.refuse();
  }

  async applySiteRoutes(_req: SiteRoutesRequest): Promise<void> {
    return this.refuse();
  }

  async getCertificateStatus(_req: { failuresSince: string }): Promise<CertificateStatusReport> {
    return this.refuse();
  }

  async applyMailRelay(_req: MailRelayApplyRequest | null): Promise<void> {
    return this.refuse();
  }

  async getMailRelayStatus(_req: { since: string }): Promise<MailRelayStatusReport> {
    return this.refuse();
  }

  async applyDnsProvider(_req: DnsProviderApplyRequest | null): Promise<void> {
    return this.refuse();
  }

  async sendTestMail(_req: MailTestRequest): Promise<MailTestResult> {
    return this.refuse();
  }

  async sendPanelMail(_req: PanelMailRequest): Promise<PanelMailResult> {
    return this.refuse();
  }

  async siteFiles<R extends SiteFilesRequest>(_req: R): Promise<SiteFilesResult<R["op"]>> {
    return this.refuse();
  }

  async siteDatabases<R extends SiteDatabasesRequest>(req: R): Promise<SiteDatabasesResult<R["op"]>> {
    if (req.op === "dropAll") {
      return {} as SiteDatabasesResult<R["op"]>;
    }
    return this.refuse();
  }

  async applySftpAccess(_req: SftpAccessApplyRequest): Promise<SftpApplyResult> {
    return this.refuse();
  }

  async getSftpStatus(): Promise<SftpStatusReport> {
    return this.refuse();
  }

  async backups<R extends BackupsRequest>(_req: R): Promise<BackupsResult<R["action"]>> {
    return this.refuse();
  }

  async manualTls<R extends ManualTlsRequest>(_req: R): Promise<ManualTlsResult<R["action"]>> {
    return this.refuse();
  }

  private refuse(): never {
    const error = new Error("Docker executor runtime is disabled in Phase 1 (HCP-SPEC-002 §1.3)");
    (error as unknown as { code: string }).code = "NOT_SUPPORTED";
    throw error;
  }

  async getObservedState(_serviceInstanceId: string): Promise<ObservedServiceState | null> {
    return null;
  }
}
