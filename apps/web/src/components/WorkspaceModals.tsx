import { countRender } from "../shared/performance";
import { CheckCircle2, CircleAlert, Info, X } from "lucide-react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api, readableError } from "../shared/api";
import { inferToastTone, upsertGoal, upsertMemory, upsertThread, type ToastState, type ToastTone } from "../shared/storeHelpers";
import type {
  ApprovalAuditInfo,
  ApprovalDecision,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  BotInfo,
  DaemonStatus,
  EngineInfo,
  GoalInfo,
  MemoryInfo,
  RoomInfo,
  RoutineInfo,
  SavedPlanInfo,
  ThreadInfo,
  TurnTraceInfo,
  UserSettings,
} from "../shared/types";
import { ApprovalsPanel } from "./ApprovalsPanel";
import { BotPanel } from "./BotPanel";
import { ChangesDrawer } from "./ChangesDrawer";
import { ConfirmDialogHost } from "./ConfirmDialog";
import { ExecutionTraceDialog } from "./ExecutionTraceDialog";
import { ExternalSessionsModal } from "./ExternalSessionsModal";
import { GoalPanel } from "./GoalPanel";
import { InboxPanel } from "./InboxPanel";
import { MemoryPanel } from "./MemoryPanel";
import { NewRoomDialog } from "./NewRoomDialog";
import { OnboardingWizard } from "./OnboardingWizard";
import { PersonaSetupModal } from "./PersonaSetupModal";
import { RoomMembersDrawer, type RoomDrawerTab } from "./RoomMembersDrawer";
import { RoutinePanel } from "./RoutinePanel";
import { SettingsDialog, type SectionId } from "./SettingsDialog";

export interface WorkspaceModalsProps {
  activeThreadId: string | null;
  activeThreadIdRef: MutableRefObject<string | null>;
  activeThread: ThreadInfo | undefined;
  activeRoom: RoomInfo | undefined;
  effectiveModel: string;
  displayBotName: string;
  engine: EngineInfo;
  daemon: DaemonStatus;
  desktopInfo?: DesktopInfo | null;
  settings: UserSettings;
  bots: BotInfo[];
  rooms: RoomInfo[];
  threads: ThreadInfo[];
  pinnedBotIds?: string[] | null;
  onToggleRailPin?: (botId: string) => void;
  goals: GoalInfo[];
  memories: MemoryInfo[];
  routines: RoutineInfo[];
  savedPlans: SavedPlanInfo[];
  deletedMemoryIds: string[];
  approvalGrants: ApprovalGrantInfo[];
  approvalAudits: ApprovalAuditInfo[];
  traces: Record<string, TurnTraceInfo>;
  traceErrors: Record<string, string>;
  latestPlanText?: string;
  turnActions: {
    grantsOpen: boolean;
    grantsLoading: boolean;
    auditsLoading: boolean;
    setGrantsOpen: Dispatch<SetStateAction<boolean>>;
    revokeGrant: (grantId: string) => Promise<void>;
    openGrants: () => Promise<void>;
    decideApproval: (id: string, d: ApprovalDecision, v: number, g?: ApprovalGrantScope) => Promise<void>;
  };
  traceTurnId: string | null;
  closeTrace: () => void;
  retryTrace: () => void;
  changesState: { open: boolean; initialFile?: string | null };
  setChangesState: Dispatch<SetStateAction<{ open: boolean; initialFile?: string | null }>>;
  onSendChangeAnnotations?: (prompt: string) => void;
  externalSessionsOpen?: boolean;
  setExternalSessionsOpen?: Dispatch<SetStateAction<boolean>>;
  routinesOpen: boolean;
  setRoutinesOpen: Dispatch<SetStateAction<boolean>>;
  goalsOpen: boolean;
  setGoalsOpen: Dispatch<SetStateAction<boolean>>;
  focusedGoalId: string | null;
  setFocusedGoalId: Dispatch<SetStateAction<string | null>>;
  memoriesOpen: boolean;
  setMemoriesOpen: Dispatch<SetStateAction<boolean>>;
  focusedMemoryBotId: string | null;
  setFocusedMemoryBotId: Dispatch<SetStateAction<string | null>>;
  setDeletedMemoryIds: Dispatch<SetStateAction<string[]>>;
  newRoomOpen: boolean;
  setNewRoomOpen: Dispatch<SetStateAction<boolean>>;
  membersOpen: boolean;
  membersTab: RoomDrawerTab;
  setMembersOpen: Dispatch<SetStateAction<boolean>>;
  botsOpen: boolean;
  setBotsOpen: Dispatch<SetStateAction<boolean>>;
  focusedBotId: string | null;
  setFocusedBotId: Dispatch<SetStateAction<string | null>>;
  setupModal: { open: boolean; botId?: string | null; seed?: string; name?: string };
  setSetupModal: Dispatch<SetStateAction<{ open: boolean; botId?: string | null; seed?: string; name?: string }>>;
  onCreateBotChat: (botId: string) => void;
  onDeleteBot?: (bot: BotInfo) => Promise<boolean>;
  inboxOpen: boolean;
  setInboxOpen: Dispatch<SetStateAction<boolean>>;
  onboardingOpen: boolean;
  setOnboardingOpen: Dispatch<SetStateAction<boolean>>;
  settingsOpen: boolean;
  settingsSection: SectionId | null;
  openSettings: (section?: SectionId) => void;
  closeSettings: () => void;
  selectThread: (threadId: string) => Promise<void>;
  loadBootstrap: () => Promise<void>;
  applySettings: (next: UserSettings, nextEngine: EngineInfo) => void;
  setThreads: Dispatch<SetStateAction<ThreadInfo[]>>;
  setBots: Dispatch<SetStateAction<BotInfo[]>>;
  setBot: Dispatch<SetStateAction<BotInfo | null>>;
  setRooms: Dispatch<SetStateAction<RoomInfo[]>>;
  setGoals: Dispatch<SetStateAction<GoalInfo[]>>;
  setMemories: Dispatch<SetStateAction<MemoryInfo[]>>;
  setRoutines: Dispatch<SetStateAction<RoutineInfo[]>>;
  setSavedPlans: Dispatch<SetStateAction<SavedPlanInfo[]>>;
  toast: ToastState | null;
  setToast: Dispatch<SetStateAction<ToastState | null>>;
  notify: (message: string) => void;
}

function WorkspaceCoreModals(props: WorkspaceModalsProps) {
  const {
    activeThreadId, activeThread, activeRoom, effectiveModel, engine, daemon, bots, goals, memories, routines,
    deletedMemoryIds, approvalGrants, approvalAudits, traces, traceErrors, latestPlanText, turnActions,
    traceTurnId, closeTrace, retryTrace, changesState, setChangesState, routinesOpen, setRoutinesOpen,
    goalsOpen, setGoalsOpen, focusedGoalId, memoriesOpen, setMemoriesOpen, focusedMemoryBotId, setFocusedMemoryBotId, setDeletedMemoryIds,
    selectThread, setGoals, setMemories, setRoutines,
  } = props;
  return (
    <>
      {turnActions.grantsOpen && (
        <ApprovalsPanel
          grants={approvalGrants}
          audits={approvalAudits}
          auditsLoading={turnActions.auditsLoading}
          loading={turnActions.grantsLoading}
          onRevoke={turnActions.revokeGrant}
          onClose={() => turnActions.setGrantsOpen(false)}
        />
      )}

      {traceTurnId && activeThreadId && (
        <ExecutionTraceDialog
          turnId={traceTurnId}
          trace={traces[traceTurnId]}
          engineModels={engine.models}
          error={traceErrors[traceTurnId]}
          onClose={closeTrace}
          onRetry={retryTrace}
        />
      )}

      {changesState.open && activeThreadId && (
        <ChangesDrawer
          threadId={activeThreadId}
          initialFile={changesState.initialFile}
          bots={props.bots}
          currentBotId={activeThread?.botId}
          onSendAnnotations={props.onSendChangeAnnotations}
          onOpenThread={(tid) => void selectThread(tid)}
          onClose={() => setChangesState({ open: false })}
        />
      )}
      {props.externalSessionsOpen && (
        <ExternalSessionsModal
          open={props.externalSessionsOpen}
          bots={props.bots}
          onClose={() => props.setExternalSessionsOpen?.(false)}
          onImported={(thread) => {
            props.setThreads((current) => upsertThread(current, thread));
            void selectThread(thread.id);
          }}
        />
      )}

      {routinesOpen && (
        <RoutinePanel
          routines={routines}
          engine={engine}
          onClose={() => setRoutinesOpen(false)}
          onOpenThread={(threadId) => void selectThread(threadId)}
          onDelete={(routineId) => setRoutines((current) => current.filter((item) => item.id !== routineId))}
          onChange={(routine) => setRoutines((current) => [...current.filter((item) => item.id !== routine.id), routine])}
        />
      )}

      {goalsOpen && (
        <GoalPanel
          goals={goals}
          focusedGoalId={focusedGoalId}
          threadId={activeThreadId}
          activeThread={activeThread}
          activeRoom={activeRoom}
          activeModel={effectiveModel}
          engine={engine}
          bots={props.bots}
          daemons={daemon.daemons}
          latestPlanText={latestPlanText}
          onClose={() => setGoalsOpen(false)}
          onChange={(goal) => setGoals((current) => upsertGoal(current, goal))}
          onOpenLaneThread={(threadId) => { setGoalsOpen(false); void selectThread(threadId); }}
        />
      )}

      {memoriesOpen && (
        <MemoryPanel
          memories={memories}
          threadId={activeThreadId}
          botId={focusedMemoryBotId ?? activeThread?.botId ?? props.bots[0]?.id ?? ""}
          rooms={props.rooms}
          bots={props.bots}
          activeRoomId={activeRoom?.id}
          deletedMemoryIds={deletedMemoryIds}
          onClose={() => { setMemoriesOpen(false); setFocusedMemoryBotId(null); setDeletedMemoryIds([]); }}
          onChange={(memory) => setMemories((current) => upsertMemory(current, memory))}
          onDelete={(memoryId) => {
            setDeletedMemoryIds((current) => (current.includes(memoryId) ? current : [...current.slice(-199), memoryId]));
            setMemories((current) => current.filter((memory) => memory.id !== memoryId));
          }}
        />
      )}
    </>
  );
}

function WorkspaceRoomDialogs(props: WorkspaceModalsProps) {
  const {
    activeThreadIdRef, activeThread, activeRoom, engine, settings, bots, goals, memories, savedPlans,
    turnActions, setGoalsOpen, setFocusedGoalId, newRoomOpen, setNewRoomOpen, membersOpen, membersTab, setMembersOpen,
    setBotsOpen, setFocusedBotId, setMemoriesOpen, setFocusedMemoryBotId, setDeletedMemoryIds, setSetupModal, selectThread, loadBootstrap, setThreads, setBots, setBot, setRooms,
    setGoals, setMemories, setSavedPlans, notify,
  } = props;
  return (
    <>
      {newRoomOpen && (
        <NewRoomDialog
          bots={bots}
          engine={engine}
          onCreated={(room, thread, createdBots) => {
            if (createdBots?.length) {
              setBots((current) => {
                const map = new Map(current.map((b) => [b.id, b]));
                for (const b of createdBots) map.set(b.id, b);
                return [...map.values()];
              });
            }
            setRooms((current) => (current.some((item) => item.id === room.id)
              ? current.map((item) => (item.id === room.id ? room : item))
              : [room, ...current]));
            setThreads((current) => upsertThread(current, thread));
            setNewRoomOpen(false);
            void selectThread(thread.id);
          }}
          onClose={() => setNewRoomOpen(false)}
        />
      )}

      {membersOpen && activeRoom && (
        <RoomMembersDrawer
          room={activeRoom}
          bots={bots}
          engine={engine}
          goals={goals}
          memories={memories}
          savedPlans={savedPlans}
          globalPermissions={settings.globalPermissions}
          activeThreadId={activeThread?.id}
          initialTab={membersTab}
          onSelectTopic={(id) => { setMembersOpen(false); void selectThread(id); }}
          onBotChange={(next) => {
            setBots((current) => current.map((item) => (item.id === next.id ? next : item)));
            setBot((current) => (current?.id === next.id ? next : current));
          }}
          onOpenBotProfile={(targetBotId) => {
            setMembersOpen(false);
            setFocusedBotId(targetBotId);
            setBotsOpen(true);
          }}
          onOpenBotMemories={(targetBotId) => {
            setMembersOpen(false);
            setFocusedMemoryBotId(targetBotId);
            setDeletedMemoryIds([]);
            setMemoriesOpen(true);
          }}
          onOpenBotSetup={(targetBotId) => {
            setMembersOpen(false);
            setSetupModal({ open: true, botId: targetBotId });
          }}
          onOpenAudit={() => {
            setMembersOpen(false);
            void turnActions.openGrants();
          }}
          onRunSavedPlan={async (plan) => {
            const targetThreadId = activeThread?.id || activeRoom.threadId;
            if (!targetThreadId) return;
            try {
              const created = await api.createGoal({
                threadId: targetThreadId,
                title: plan.title,
                objective: plan.objective,
                acceptance: plan.acceptance,
                steps: plan.steps.length > 0 ? plan.steps : undefined,
              });
              setGoals((current) => upsertGoal(current, created.goal));
              setFocusedGoalId(created.goal.id);
              setMembersOpen(false);
              setGoalsOpen(true);
            } catch (reason) {
              notify(readableError(reason));
            }
          }}
          onChange={(room, thread) => {
            setRooms((current) => current.map((item) => (item.id === room.id ? room : item)));
            if (thread) setThreads((current) => upsertThread(current, thread));
          }}
          onDeleted={(roomId) => {
            setRooms((current) => current.filter((item) => item.id !== roomId));
            void loadBootstrap();
          }}
          onRefresh={async () => {
            try {
              const [{ rooms: latestRooms }, plansRes, memsRes, context] = await Promise.all([
                api.rooms(),
                api.savedPlans(),
                activeThreadIdRef.current ? api.memories(activeThreadIdRef.current) : Promise.resolve({ memories: [] }),
                activeThreadIdRef.current ? api.threadContext(activeThreadIdRef.current) : Promise.resolve(null),
              ]);
              setRooms(latestRooms);
              setSavedPlans(plansRes.savedPlans ?? []);
              if (memsRes.memories) setMemories(memsRes.memories);
              if (context?.thread) setThreads((current) => upsertThread(current, context.thread));
            } catch {
              // preserve UI error state
            }
          }}
          onClose={() => setMembersOpen(false)}
        />
      )}
    </>
  );
}

function WorkspaceSystemDialogs(props: WorkspaceModalsProps) {
  const {
    activeThreadIdRef, displayBotName, engine, daemon, desktopInfo, settings, bots, threads,
    turnActions, setGoalsOpen, setFocusedGoalId, setMemoriesOpen, setDeletedMemoryIds,
    botsOpen, setBotsOpen, focusedBotId, setFocusedBotId, setupModal, setSetupModal, onCreateBotChat, onDeleteBot, inboxOpen, setInboxOpen,
    onboardingOpen, setOnboardingOpen, settingsOpen, settingsSection, openSettings, closeSettings,
    selectThread, loadBootstrap, applySettings, setBots, setBot, setRooms, setThreads, setGoals, notify,
  } = props;
  return (
    <>
      {botsOpen && (
        <BotPanel
          bots={bots}
          rooms={props.rooms}
          engine={engine}
          initialBotId={focusedBotId}
          globalPermissions={settings.globalPermissions}
          threads={threads}
          pinnedBotIds={props.pinnedBotIds}
          onToggleRailPin={props.onToggleRailPin}
          onSelectThread={(threadId) => {
            setBotsOpen(false);
            setFocusedBotId(null);
            void selectThread(threadId);
          }}
          onCreateAndChat={onCreateBotChat}
          onOpenAudit={() => {
            setBotsOpen(false);
            setFocusedBotId(null);
            void turnActions.openGrants();
          }}
          onOpenSetupWizard={(opts) => {
            setBotsOpen(false);
            setSetupModal({ open: true, botId: opts?.botId ?? null, seed: opts?.seed, name: opts?.name });
          }}
          onRoomCreated={(createdRoom, createdThread) => {
            setRooms((current) => [...current.filter((item) => item.id !== createdRoom.id), createdRoom]);
            if (createdThread) setThreads((current) => upsertThread(current, createdThread));
            setBotsOpen(false);
            setFocusedBotId(null);
            if (createdThread) void selectThread(createdThread.id);
          }}
          onChange={(next) => {
            setBots((current) => (current.some((item) => item.id === next.id)
              ? current.map((item) => (item.id === next.id ? next : item))
              : [...current, next]));
            setBot((current) => (current?.id === next.id ? next : current));
          }}
          onDelete={(botId) => setBots((current) => current.filter((item) => item.id !== botId))}
          onDeleteBot={onDeleteBot}
          onSettingsUpdated={applySettings}
          onClose={() => { setBotsOpen(false); setFocusedBotId(null); }}
        />
      )}

      {inboxOpen && (
        <InboxPanel
          threads={threads}
          bots={bots}
          onSelectThread={(threadId) => void selectThread(threadId)}
          onOpenGoals={(goal) => {
            if (activeThreadIdRef.current !== goal.threadId) void selectThread(goal.threadId);
            setGoals((current) => (current.some((item) => item.id === goal.id && item.version >= goal.version)
              ? current
              : upsertGoal(current, goal)));
            setFocusedGoalId(goal.id);
            setGoalsOpen(true);
          }}
          onOpenMemories={() => { setDeletedMemoryIds([]); setMemoriesOpen(true); }}
          onApprovalDecision={(approval: ApprovalInfo, decision, grantScope) =>
            turnActions.decideApproval(approval.id, decision, approval.version, grantScope)}
          onChanged={() => void loadBootstrap()}
          onClose={() => setInboxOpen(false)}
        />
      )}

      {onboardingOpen && (
        <OnboardingWizard
          desktop={desktopInfo}
          daemon={daemon}
          engine={engine}
          onOpenProviders={() => openSettings("providers")}
          onRefreshBootstrap={loadBootstrap}
          onClose={() => setOnboardingOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          botName={displayBotName}
          desktop={desktopInfo}
          daemon={daemon}
          engine={engine}
          settings={settings}
          initialSection={settingsSection ?? undefined}
          onClose={closeSettings}
          onSaved={applySettings}
          onOpenOnboarding={() => {
            closeSettings();
            setOnboardingOpen(true);
          }}
          onBotsImported={() => {
            void api.bots().then((res) => setBots(res.bots)).catch(() => {});
          }}
        />
      )}

      {setupModal.open && (
        <PersonaSetupModal
          bots={bots}
          engine={engine}
          initialBotId={setupModal.botId}
          initialSeed={setupModal.seed}
          initialName={setupModal.name}
          notify={notify}
          onSaved={(savedBot) => {
            setBots((current) => (current.some((item) => item.id === savedBot.id)
              ? current.map((item) => (item.id === savedBot.id ? savedBot : item))
              : [...current, savedBot]));
            setBot((current) => (current?.id === savedBot.id ? savedBot : current));
          }}
          onClose={() => setSetupModal({ open: false })}
        />
      )}
    </>
  );
}

function ToastBanner({ toast, onDismiss }: { toast: ToastState; onDismiss: () => void }) {
  const tone: ToastTone = inferToastTone(toast.message, toast.tone);
  const Icon = tone === "success" ? CheckCircle2 : tone === "info" ? Info : CircleAlert;
  return (
    <div className={`toast is-${tone}`} role={tone === "error" ? "alert" : "status"} key={toast.id}>
      <Icon size={17} />
      <span>{toast.message}</span>
      <button type="button" className="icon-button" onClick={onDismiss} aria-label="关闭提示" title="关闭提示">
        <X size={15} />
      </button>
    </div>
  );
}

export function WorkspaceModals(props: WorkspaceModalsProps) {
  countRender("Tasks");
  return (
    <>
      <WorkspaceCoreModals {...props} />
      <WorkspaceRoomDialogs {...props} />
      <WorkspaceSystemDialogs {...props} />
      <ConfirmDialogHost />
      {props.toast && (
        <ToastBanner toast={props.toast} onDismiss={() => props.setToast(null)} />
      )}
    </>
  );
}
