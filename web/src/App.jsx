import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { viewFromUrl, urlForView } from './route.js';
import Sidebar from './components/Sidebar.jsx';
import WorkflowListPage from './components/WorkflowListPage.jsx';
import WorkflowDetailPage from './components/WorkflowDetailPage.jsx';
import MetadataPage from './components/MetadataPage.jsx';
import ScriptStage from './components/stages/ScriptStage.jsx';
import ImagesStage from './components/stages/ImagesStage.jsx';
import ReviewStage from './components/stages/ReviewStage.jsx';
import NarrationStage from './components/stages/NarrationStage.jsx';
import CompileStage from './components/stages/CompileStage.jsx';
import MusicStage from './components/stages/MusicStage.jsx';
import PolishingStage from './components/stages/PolishingStage.jsx';
import SettingsPage from './components/SettingsPage.jsx';
import AnalyticsDashboard from './components/AnalyticsDashboard.jsx';
import VoiceStudio from './components/VoiceStudio.jsx';
import NewWorkflowDialog from './components/NewWorkflowDialog.jsx';
import { nextStage } from './stages.js';

const ACTIVE_PROFILE_KEY = 'fgs.activeProfileId';

function bucketOf(w) {
  if (w.youtube?.status === 'uploaded') return 'uploaded';
  if (w.status === 'rendering' || w.status === 'done') return 'approved';
  if (w.status === 'failed') return 'failed';
  return 'new';
}

export default function App() {
  const [workflows, setWorkflows] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [activeProfileId, setActiveProfileIdState] = useState(
    () => localStorage.getItem(ACTIVE_PROFILE_KEY) || null
  );
  const [view, setViewState] = useState(() => viewFromUrl(window.location.pathname));
  const [newDialogOpen, setNewDialogOpen] = useState(false);

  const setActiveProfileId = useCallback((id) => {
    setActiveProfileIdState(id);
    if (id) localStorage.setItem(ACTIVE_PROFILE_KEY, id);
    else localStorage.removeItem(ACTIVE_PROFILE_KEY);
  }, []);

  const navigate = useCallback((next) => {
    setViewState((prev) => {
      const merged = { ...prev, ...next };
      const url = urlForView(merged);
      if (url !== window.location.pathname + window.location.search) {
        window.history.pushState(null, '', url);
      }
      return merged;
    });
  }, []);

  // Sync view state when the user uses the browser back/forward buttons.
  useEffect(() => {
    const onPopState = () => setViewState(viewFromUrl(window.location.pathname));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // First load on '/': replace history entry so back doesn't bounce here.
  useEffect(() => {
    if (window.location.pathname === '/') {
      window.history.replaceState(null, '', urlForView(view));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [ws, ps] = await Promise.all([api.listWorkflows(), api.listProfiles()]);
      setWorkflows(ws);
      setProfiles(ps);
    } catch (err) {
      console.error('refresh failed', err);
    }
  }, []);

  useEffect(() => {
    refresh();
    const i = setInterval(refresh, 3000);
    return () => clearInterval(i);
  }, [refresh]);

  // Keep activeProfileId valid as profiles change.
  useEffect(() => {
    if (profiles.length === 0) {
      if (activeProfileId) setActiveProfileId(null);
      return;
    }
    if (!activeProfileId || !profiles.some((p) => p.id === activeProfileId)) {
      setActiveProfileId(profiles[0].id);
    }
  }, [profiles, activeProfileId, setActiveProfileId]);

  // After OAuth callback: auto-select the just-connected profile.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connectedTitle = params.get('connected');
    if (!connectedTitle || profiles.length === 0) return;
    const p = profiles.find((p) => p.channelTitle === connectedTitle);
    if (p) {
      setActiveProfileId(p.id);
      const target = params.get('new') === '1' ? '/settings' : '/workflows';
      window.history.replaceState(null, '', target);
      setViewState(viewFromUrl(target));
    } else {
      window.history.replaceState(null, '', '/workflows');
    }
  }, [profiles, setActiveProfileId]);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) || null,
    [profiles, activeProfileId]
  );

  const visibleWorkflows = useMemo(
    () => (activeProfile ? workflows.filter((w) => w.profileId === activeProfile.id) : []),
    [workflows, activeProfile]
  );

  // Split workflows by videoMode so the sidebar shows Shorts vs Long-form
  // separately, and each page only renders its own. videoMode is defaulted
  // to 'short' server-side for any workflow created before the field
  // existed, so the partition is total.
  const shortWorkflows = useMemo(
    () => visibleWorkflows.filter((w) => (w.videoMode || 'short') !== 'long'),
    [visibleWorkflows]
  );
  const longWorkflows = useMemo(
    () => visibleWorkflows.filter((w) => w.videoMode === 'long'),
    [visibleWorkflows]
  );

  const failedCount = useMemo(
    () => visibleWorkflows.filter((w) => w.status === 'failed').length,
    [visibleWorkflows]
  );

  const selectedWorkflow = useMemo(() => {
    if (!view.workflowId) return null;
    return workflows.find((w) => w.id === view.workflowId) || null;
  }, [workflows, view.workflowId]);

  const openWorkflow = (id) => {
    // Wizard mode: take the user to whichever stage the workflow is currently
    // on. The `detail` view is now a thin redirector to that stage.
    const w = workflows.find((x) => x.id === id);
    const stage = w && w.sourceMode === 'story' ? nextStage(w) : 'detail';
    navigate({ page: stage, workflowId: id });
  };

  const navigateToStage = (stage) => {
    if (!view.workflowId) return;
    navigate({ page: stage, workflowId: view.workflowId });
  };

  const backToList = () => {
    navigate({ page: 'workflows', workflowId: null });
  };

  const onSelectProfile = (id) => {
    setActiveProfileId(id);
    navigate({ page: 'workflows', workflowId: null });
  };

  const onCreate = async ({ prompt, sourceMode, videoMode }) => {
    if (!activeProfile) return;
    const w = await api.createWorkflow({ profileId: activeProfile.id, prompt, sourceMode, videoMode });
    setNewDialogOpen(false);
    refresh();
    openWorkflow(w.id);
  };

  const renderPage = () => {
    if (!activeProfile) {
      return (
        <div className="page-empty">
          <h2>No channel selected</h2>
          <p>
            {profiles.length === 0
              ? 'Click ＋ Connect account in the sidebar to get started.'
              : 'Pick a channel from the sidebar.'}
          </p>
        </div>
      );
    }
    if (view.page === 'settings') {
      return (
        <SettingsPage
          profile={activeProfile}
          onChange={refresh}
          onDisconnected={() => {
            setActiveProfileId(null);
            navigate({ page: 'workflows' });
            refresh();
          }}
        />
      );
    }
    if (view.page === 'analytics') {
      return <AnalyticsDashboard activeProfile={activeProfile} />;
    }
    if (view.page === 'voice') {
      return <VoiceStudio />;
    }
    if (['script', 'images', 'review', 'narration', 'compile', 'music', 'polishing'].includes(view.page)) {
      const Stage = {
        script: ScriptStage,
        images: ImagesStage,
        review: ReviewStage,
        narration: NarrationStage,
        compile: CompileStage,
        music: MusicStage,
        polishing: PolishingStage,
      }[view.page];
      return (
        <Stage
          workflow={selectedWorkflow}
          onBack={backToList}
          onChange={refresh}
          onNavigate={navigateToStage}
        />
      );
    }
    if (view.page === 'upload') {
      return (
        <MetadataPage
          workflow={selectedWorkflow}
          profiles={profiles}
          onBack={backToList}
          onChange={refresh}
          onNavigate={navigateToStage}
        />
      );
    }
    if (view.page === 'detail') {
      // Story workflows: redirect to the appropriate stage. Reddit/Pexels
      // workflows fall through to the legacy single-page card view.
      if (selectedWorkflow?.sourceMode === 'story') {
        const stage = nextStage(selectedWorkflow);
        // Use a microtask so we don't update state during render.
        Promise.resolve().then(() =>
          navigate({ page: stage, workflowId: selectedWorkflow.id })
        );
        return null;
      }
      return (
        <WorkflowDetailPage
          workflow={selectedWorkflow}
          profiles={profiles}
          onBack={backToList}
          onChange={refresh}
        />
      );
    }
    if (view.page === 'workflows-long') {
      return (
        <WorkflowListPage
          workflows={longWorkflows}
          activeProfile={activeProfile}
          onOpen={openWorkflow}
          onNew={() => setNewDialogOpen({ videoMode: 'long' })}
          videoMode="long"
        />
      );
    }
    // 'workflows' is the default — Shorts only
    return (
      <WorkflowListPage
        workflows={shortWorkflows}
        activeProfile={activeProfile}
        onOpen={openWorkflow}
        onNew={() => setNewDialogOpen({ videoMode: 'short' })}
        videoMode="short"
      />
    );
  };

  return (
    <div className="app-layout">
      <Sidebar
        profiles={profiles}
        activeProfileId={activeProfileId}
        view={view}
        workflowCount={shortWorkflows.length}
        longCount={longWorkflows.length}
        failedCount={failedCount}
        onSelectProfile={onSelectProfile}
        onNavigate={navigate}
      />
      <main
        className={`main-content ${
          // Flip image previews to 16:9 landscape when we're on a long-form
          // workflow page or the long-form list. CSS rules under
          // `.videoMode-long` override the default 9:16 aspect on thumbs,
          // variant tiles, scene previews, etc.
          view.page === 'workflows-long' ||
          (selectedWorkflow?.videoMode === 'long' &&
            ['script', 'images', 'review', 'narration', 'compile', 'music', 'upload', 'detail'].includes(
              view.page
            ))
            ? 'videoMode-long'
            : ''
        }`}
      >
        {renderPage()}
      </main>

      <NewWorkflowDialog
        open={!!newDialogOpen}
        profile={activeProfile}
        videoMode={
          typeof newDialogOpen === 'object' ? newDialogOpen.videoMode : 'short'
        }
        onClose={() => setNewDialogOpen(false)}
        onSubmit={onCreate}
      />
    </div>
  );
}
