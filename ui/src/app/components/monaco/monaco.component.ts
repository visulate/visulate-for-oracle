/*!
 * Copyright 2026 Visulate LLC. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, HostListener, Input, OnDestroy, OnInit, TemplateRef, ViewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { RestService } from '../../services/rest.service';
import { StateService, AiFileChange } from '../../services/state.service';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatMenuTrigger } from '@angular/material/menu';
import { GitAuthDialogComponent } from '../git-auth-dialog/git-auth-dialog.component';
import { GitCommitDialogComponent } from '../git-commit-dialog/git-commit-dialog.component';
import { GitStatusDialogComponent } from '../git-status-dialog/git-status-dialog.component';
import { GitRemoteDialogComponent } from '../git-remote-dialog/git-remote-dialog.component';
import { GitAssociationsDialogComponent } from '../git-associations-dialog/git-associations-dialog.component';
import { CopyToRepoDialogComponent } from '../copy-to-repo-dialog/copy-to-repo-dialog.component';
import { ChatComponent } from '../chat/chat.component';
import { forkJoin, of, Subject } from 'rxjs';
import { catchError, takeUntil } from 'rxjs/operators';

declare var monaco: any;

export interface FileTreeNode {
  name: string;
  path: string;
  type: 'file' | 'folder';
  children?: FileTreeNode[];
  expanded?: boolean;
  dbBadges?: string[];
  extraBadgeCount?: number;
  gitStatus?: string;
}

export interface OpenEditorTab {
  key: string;
  repo: string;
  path: string;
  name: string;
  content: string;
  savedContent: string;
  isDirty: boolean;
  isMarkdown: boolean;
  mdViewMode: 'edit' | 'split' | 'preview';
  loaded: boolean;
  aiDiff?: AiFileChange | null;
}

export interface WorkspaceState {
  folderName: string;
  fullPath: string;
  isGitRepo: boolean;
  isMemoryRepo?: boolean;
  hasRemote?: boolean;
  expanded: boolean;
  loaded: boolean;
  loading: boolean;
  files: string[];
  filteredFiles: string[];
  treeNodes: FileTreeNode[];
  dbMapData: any;
  gitStatus: any;
  gitFileStatusMap: Record<string, string>;
}

@Component({
  selector: 'app-monaco',
  templateUrl: './monaco.component.html',
  styleUrls: ['./monaco.component.css'],
  standalone: false
})
export class MonacoComponent implements OnInit, AfterViewInit, OnDestroy {
  @ViewChild('editorContainer', { static: false }) editorContainer!: ElementRef;

  @Input() projectId: string = 'default-project';
  @Input() selectedFilePath: string = '';

  public isDarkMode: boolean = false;
  private destroy$ = new Subject<void>();
  private isDestroyed: boolean = false;

  public baseReposDir: string = '';
  public memoryRepoName: string = 'visulate-memory';
  public localRepos: Array<{ folderName: string; fullPath: string; isGitRepo: boolean; isMemoryRepo?: boolean; hasRemote?: boolean }> = [];
  public dbEndpoints: Array<{ endpoint: string; description: string; dbType?: string }> = [];
  public associations: Array<{ db: string; repo: string; role: string }> = [];
  public gitStatus: {
    projectId: string;
    branch: string;
    upstream: string | null;
    remotes: Array<{ name: string; url: string }>;
    hasRemote: boolean;
    isMemoryRepo: boolean;
    ahead: number;
    behind: number;
    files: Array<{ path: string; indexStatus: string; workTreeStatus: string; status: string }>;
  } | null = null;
  public gitFileStatusMap: Record<string, string> = {};
  public workspaceMap: Record<string, WorkspaceState> = {};
  public compareSource: { repo: string; path: string } | null = null;
  public activeCompare: { leftRepo: string; leftPath: string; rightRepo: string; rightPath: string } | null = null;
  public activeAiDiff: AiFileChange | null = null;
  public openTabs: OpenEditorTab[] = [];
  public activeTabKey: string = '';
  private isUpdatingModelProgrammatically: boolean = false;

  public get activeTab(): OpenEditorTab | null {
    if (!this.activeTabKey) return null;
    return this.openTabs.find(t => t.key === this.activeTabKey) || null;
  }

  public makeTabKey(repo: string, filePath: string): string {
    return `${repo || ''}::${filePath}`;
  }

  public trackByTabKey(_index: number, tab: OpenEditorTab): string {
    return tab.key;
  }

  public getTabSublabel(tab: OpenEditorTab): string {
    if (!tab) return '';
    const duplicates = this.openTabs.filter(t => t.name === tab.name);
    if (duplicates.length <= 1) return '';
    const parts = tab.path.split('/');
    if (parts.length > 1) {
      return parts[parts.length - 2];
    }
    return tab.repo || '';
  }

  private snapshotActiveTabBuffer(): void {
    const tab = this.activeTab;
    if (!tab) return;
    if (tab.isMarkdown) {
      tab.mdViewMode = this.mdViewMode;
    }
    if (this.viewMode === 'editor' && this.monacoEditor && !this.isUpdatingModelProgrammatically) {
      const currentVal = this.monacoEditor.getValue();
      tab.content = currentVal;
      if (tab.loaded) {
        tab.isDirty = tab.content !== tab.savedContent;
      }
    }
  }

  private buildTabMonacoUri(repo: string, filePath: string): any {
    const safeRepo = encodeURIComponent(repo || 'default');
    const safePath = (filePath || 'untitled')
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .map(seg => encodeURIComponent(seg))
      .join('/') || 'untitled';
    return monaco.Uri.parse(`inmemory://workbench/${safeRepo}/${safePath}`);
  }

  private disposeTabMonacoModel(repo: string, filePath: string): void {
    if (typeof monaco === 'undefined' || !monaco?.editor) return;
    try {
      const uri = this.buildTabMonacoUri(repo, filePath);
      const model = monaco.editor.getModel(uri);
      if (model) {
        model.dispose();
      }
    } catch (_) { }
  }

  private ensureTabEntry(
    repo: string,
    filePath: string,
    mdModeOverride?: 'edit' | 'split' | 'preview'
  ): OpenEditorTab {
    const key = this.makeTabKey(repo, filePath);
    let tab = this.openTabs.find(t => t.key === key);
    const isMd = filePath.toLowerCase().endsWith('.md') || filePath.toLowerCase().endsWith('.markdown');
    const latestAi = typeof this.state.getLatestAiFileChange === 'function'
      ? this.state.getLatestAiFileChange(repo, filePath)
      : null;

    if (!tab) {
      const parts = filePath.split('/');
      const defaultMdMode: 'edit' | 'split' | 'preview' = mdModeOverride
        || (isMd ? (this.mdViewMode || 'edit') : 'edit');
      tab = {
        key,
        repo,
        path: filePath,
        name: parts[parts.length - 1] || filePath,
        content: '',
        savedContent: '',
        isDirty: false,
        isMarkdown: isMd,
        mdViewMode: defaultMdMode,
        loaded: false,
        aiDiff: latestAi
      };
      this.openTabs = [...this.openTabs, tab];
    } else {
      if (mdModeOverride && isMd) {
        tab.mdViewMode = mdModeOverride;
      }
      if (latestAi && (!tab.aiDiff || latestAi.timestamp >= tab.aiDiff.timestamp)) {
        tab.aiDiff = latestAi;
      }
    }
    return tab;
  }

  public activateTab(tab: OpenEditorTab): void {
    if (!tab) return;
    if (this.activeTabKey === tab.key && this.viewMode !== 'migration' && !this.activeCompare && !this.activeAiDiff) {
      return;
    }
    this.snapshotActiveTabBuffer();
    this.activeCompare = null;
    this.activeAiDiff = null;
    if (tab.repo && this.selectedRepoFolder !== tab.repo) {
      this.activateWorkspace(tab.repo, false);
    }
    const modeChanged = this.viewMode !== 'editor';
    if (modeChanged) {
      this.viewMode = 'editor';
    }
    this.openFile(tab.path, { mdMode: tab.isMarkdown ? tab.mdViewMode : 'edit' });
    if (modeChanged) {
      this.cdRef.detectChanges();
      this.layoutEditorsSoon();
    }
  }

  public onTabAuxClick(event: MouseEvent, tab: OpenEditorTab): void {
    if (event.button === 1) {
      event.preventDefault();
      event.stopPropagation();
      this.closeTab(tab);
    }
  }

  public closeTab(tab: OpenEditorTab, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    if (!tab) return;
    if (tab.key === this.activeTabKey) {
      this.snapshotActiveTabBuffer();
    }
    if (tab.isDirty) {
      if (!confirm(`Discard unsaved changes to '${tab.name}'?`)) {
        return;
      }
    }
    const idx = this.openTabs.findIndex(t => t.key === tab.key);
    if (idx === -1) return;

    this.disposeTabMonacoModel(tab.repo, tab.path);
    const nextTabs = this.openTabs.filter(t => t.key !== tab.key);
    this.openTabs = nextTabs;

    if (this.activeAiDiff && this.activeAiDiff.repo === tab.repo && this.activeAiDiff.path === tab.path) {
      this.activeAiDiff = null;
    }

    if (this.activeTabKey === tab.key) {
      if (nextTabs.length > 0) {
        const nextTab = nextTabs[Math.max(0, idx - 1)];
        this.activeTabKey = '';
        this.activateTab(nextTab);
      } else {
        this.clearOpenEditorState('Closed document');
      }
    } else {
      this.cdRef.detectChanges();
    }
  }

  public closeOtherTabs(keepTab?: OpenEditorTab): void {
    const anchor = keepTab || this.activeTab;
    if (!anchor) return;
    this.snapshotActiveTabBuffer();
    const others = this.openTabs.filter(t => t.key !== anchor.key);
    const dirtyOthers = others.filter(t => t.isDirty);
    if (dirtyOthers.length > 0) {
      if (!confirm(`Discard unsaved changes in ${dirtyOthers.length} other tab(s)?`)) {
        return;
      }
    }
    for (const t of others) {
      this.disposeTabMonacoModel(t.repo, t.path);
    }
    this.openTabs = [anchor];
    if (this.activeTabKey !== anchor.key) {
      this.activeTabKey = '';
      this.activateTab(anchor);
    } else {
      this.cdRef.detectChanges();
    }
  }

  public closeAllTabs(): void {
    this.snapshotActiveTabBuffer();
    const dirtyTabs = this.openTabs.filter(t => t.isDirty);
    if (dirtyTabs.length > 0) {
      if (!confirm(`Discard unsaved changes in ${dirtyTabs.length} open document(s)?`)) {
        return;
      }
    }
    for (const t of this.openTabs) {
      this.disposeTabMonacoModel(t.repo, t.path);
    }
    this.openTabs = [];
    this.clearOpenEditorState('Closed all documents');
  }

  private clearOpenEditorState(statusMessage?: string): void {
    this.activeTabKey = '';
    this.selectedFilePath = '';
    this.activeFileContent = '';
    this.originalContent = '';
    this.modifiedContent = '';
    this.markdownPreviewContent = '';
    this.activeCompare = null;
    this.activeAiDiff = null;
    this.currentFileDbObjects = [];
    if (this.viewMode === 'diff') {
      this.viewMode = 'editor';
    }
    if (this.monacoEditor) {
      this.isUpdatingModelProgrammatically = true;
      try {
        this.monacoEditor.setValue('');
      } catch (_) { }
      this.isUpdatingModelProgrammatically = false;
    }
    const url = this.router.url || '';
    if (url.includes('/workbench') && this.route.snapshot.queryParams['file']) {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { file: null },
        queryParamsHandling: 'merge',
        replaceUrl: true
      });
    }
    if (statusMessage) {
      this.setStatus(statusMessage, false);
    }
    this.cdRef.detectChanges();
  }

  public handleAiFileChanged(change: AiFileChange): void {
    if (!change || !change.path) return;
    const repo = change.repo || this.selectedRepoFolder || this.projectId || '';
    const key = this.makeTabKey(repo, change.path);
    const existingTab = this.openTabs.find(t => t.key === key);
    if (existingTab) {
      existingTab.aiDiff = change;
      if (change.action === 'deleted') {
        if (!existingTab.isDirty && this.activeAiDiff?.path !== change.path) {
          this.closeTab(existingTab);
        }
      } else if (!existingTab.isDirty) {
        if (change.truncated) {
          // Never overwrite tab buffers with a truncated preview snapshot; reload full content from disk
          existingTab.loaded = false;
          if (this.activeTabKey === key && this.viewMode === 'editor' && !this.activeCompare && !this.activeAiDiff) {
            this.loadFileContent();
          }
        } else {
          existingTab.content = change.after || '';
          existingTab.savedContent = change.after || '';
          existingTab.loaded = true;
          if (this.activeTabKey === key && this.viewMode === 'editor' && !this.activeCompare && !this.activeAiDiff) {
            this.activeFileContent = existingTab.content;
            this.setMarkdownPreview(existingTab.content);
            try {
              this.updateSingleEditorModel();
            } catch (_) { }
          }
        }
      }
    }
    if (repo && this.workspaceMap[repo]) {
      this.loadWorkspaceFiles(repo, repo === this.selectedRepoFolder);
      this.loadGitStatusForWorkspace(repo);
    }
    if (repo === this.selectedRepoFolder) {
      this.loadGitStatus();
    }
    const actionLabel = change.action === 'created'
      ? 'created'
      : (change.action === 'deleted' ? 'deleted' : 'updated');
    this.setStatus(
      `AI ${actionLabel} ${change.path} (+${change.addedLines}/-${change.removedLines})`,
      false
    );
    this.cdRef.detectChanges();
  }

  public openAiFileDiff(change: AiFileChange | null | undefined): void {
    if (!change || !change.path) return;
    this.snapshotActiveTabBuffer();
    const repo = change.repo || this.selectedRepoFolder || this.projectId || '';
    if (repo && this.selectedRepoFolder !== repo && this.workspaceMap[repo]) {
      this.activateWorkspace(repo, false);
    }
    const tab = this.ensureTabEntry(repo, change.path);
    tab.aiDiff = change;
    // Never overwrite unsaved user edits or replace full tab content with a truncated preview snapshot
    if (!tab.isDirty && !change.truncated) {
      tab.content = change.after || '';
      tab.savedContent = change.after || '';
      tab.isDirty = false;
      tab.loaded = true;
    }

    this.activeTabKey = tab.key;
    this.activeCompare = null;
    this.activeAiDiff = change;
    this.selectedFilePath = change.path;
    this.activeFileContent = tab.isDirty ? tab.content : (change.truncated ? tab.content : (change.after || ''));
    this.originalContent = change.before || '';
    this.modifiedContent = change.after || '';
    this.viewMode = 'diff';
    this.updateCurrentFileDbObjects();

    const url = this.router.url || '';
    if (url.includes('/workbench') && this.route.snapshot.queryParams['mode'] === 'migration') {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { mode: null, file: change.path, projectId: repo || undefined },
        queryParamsHandling: 'merge',
        replaceUrl: true
      });
    }

    this.cdRef.detectChanges();
    setTimeout(() => {
      if (this.isDestroyed) return;
      this.initMonaco();
      try {
        this.updateDiffEditorModels();
      } catch (e) {
        console.error('Error setting AI diff models:', e);
      }
      if (this.diffEditor) {
        this.diffEditor.layout();
      }
      this.setStatus(
        `Viewing AI Diff for ${change.path} (+${change.addedLines}/-${change.removedLines})`,
        false
      );
      this.cdRef.detectChanges();
    }, 0);
  }

  public exitAiDiff(): void {
    this.activeAiDiff = null;
    this.viewMode = 'editor';
    this.cdRef.detectChanges();
    setTimeout(() => {
      if (this.isDestroyed) return;
      this.initMonaco();
      if (this.activeTab) {
        this.activeFileContent = this.activeTab.content;
        this.setMarkdownPreview(this.activeFileContent);
        this.updateSingleEditorModel();
      } else if (this.selectedFilePath) {
        this.loadFileContent();
      }
      if (this.monacoEditor) {
        this.monacoEditor.layout();
      }
      this.cdRef.detectChanges();
    }, 0);
  }

  public revertAiChange(changeOverride?: AiFileChange | null): void {
    const target = changeOverride || this.activeAiDiff || this.activeTab?.aiDiff;
    if (!target || !target.path) return;
    const repo = target.repo || this.selectedRepoFolder || this.projectId;
    if (!repo) return;

    if (target.action === 'created') {
      if (!confirm(`Revert AI creation by deleting '${target.path}' from '${repo}'?`)) {
        return;
      }
      this.restService.deleteGitFile$(repo, target.path).subscribe({
        next: () => {
          if (typeof this.state.clearLatestAiFileChange === 'function') {
            this.state.clearLatestAiFileChange(repo, target.path);
          }
          const tab = this.openTabs.find(t => t.key === this.makeTabKey(repo, target.path));
          if (tab) {
            tab.isDirty = false;
            tab.aiDiff = null;
            this.closeTab(tab);
          } else {
            this.activeAiDiff = null;
          }
          this.loadWorkspaceFiles(repo, repo === this.selectedRepoFolder);
          this.loadGitStatus();
          this.snackBar.open(`Reverted newly created file '${target.path}'`, 'Dismiss', { duration: 4000 });
        },
        error: (err) => {
          this.snackBar.open(`Revert failed: ${err?.error?.error || err?.message}`, 'Dismiss', { duration: 5000 });
        }
      });
      return;
    }

    if (target.truncated) {
      this.snackBar.open(
        `Cannot revert '${target.path}' from AI snapshot because the inline preview was truncated. Use Git Discard Changes instead.`,
        'Dismiss',
        { duration: 6000 }
      );
      return;
    }

    const confirmMsg = target.action === 'deleted'
      ? `Restore AI-deleted file '${target.path}' from its before snapshot?`
      : `Revert AI edits to '${target.path}' back to its before snapshot?`;
    if (!confirm(confirmMsg)) {
      return;
    }
    const targetTabKey = this.makeTabKey(repo, target.path);
    this.restService.saveGitFile$(repo, target.path, target.before || '').subscribe({
      next: () => {
        if (typeof this.state.clearLatestAiFileChange === 'function') {
          this.state.clearLatestAiFileChange(repo, target.path);
        }
        const tab = this.openTabs.find(t => t.key === targetTabKey);
        if (tab) {
          tab.content = target.before || '';
          tab.savedContent = target.before || '';
          tab.isDirty = false;
          tab.loaded = true;
          tab.aiDiff = null;
        }
        const isStillActiveTarget = this.activeTabKey === targetTabKey
          || (this.activeAiDiff && this.makeTabKey(this.activeAiDiff.repo || repo, this.activeAiDiff.path) === targetTabKey);
        if (isStillActiveTarget) {
          this.activeAiDiff = null;
          this.activeFileContent = target.before || '';
          this.setMarkdownPreview(this.activeFileContent);
          this.viewMode = 'editor';
          this.cdRef.detectChanges();
          setTimeout(() => {
            if (this.isDestroyed) return;
            this.initMonaco();
            this.updateSingleEditorModel();
            if (this.monacoEditor) this.monacoEditor.layout();
            this.loadWorkspaceFiles(repo, repo === this.selectedRepoFolder);
            this.loadGitStatus();
            this.cdRef.detectChanges();
          }, 0);
        } else {
          this.loadWorkspaceFiles(repo, repo === this.selectedRepoFolder);
          this.loadGitStatus();
          this.cdRef.detectChanges();
        }
        this.snackBar.open(`Reverted AI changes to '${target.path}'`, 'Dismiss', { duration: 4000 });
      },
      error: (err) => {
        this.snackBar.open(`Revert failed: ${err?.error?.error || err?.message}`, 'Dismiss', { duration: 5000 });
      }
    });
  }

  public get compareSourceLabel(): string {
    if (!this.compareSource) return '';
    const file = this.compareSource.path.split('/').pop() || this.compareSource.path;
    return `${this.compareSource.repo}/${file}`;
  }

  public get totalGitBadgeCount(): number {
    return this.dirtyFileCount + (this.hasConfiguredRemote ? this.aheadCount : 0);
  }

  public get activeDbRoleLabel(): string | null {
    return this.getRepoRoleForCurrentDb(this.selectedRepoFolder);
  }

  public get activeRemoteName(): string {
    return this.gitStatus?.remotes?.[0]?.name || 'origin';
  }

  public get activeFileLanguageLabel(): string {
    if (!this.selectedFilePath) return '';
    const file = this.selectedFilePath.split('/').pop() || '';
    const ext = file.includes('.') ? file.split('.').pop()!.toLowerCase() : '';
    const map: Record<string, string> = {
      sql: 'SQL', pks: 'PL/SQL', pkb: 'PL/SQL', pls: 'PL/SQL',
      md: 'Markdown', markdown: 'Markdown',
      ts: 'TypeScript', js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
      py: 'Python', java: 'Java', json: 'JSON', yaml: 'YAML', yml: 'YAML',
      html: 'HTML', css: 'CSS', scss: 'SCSS', xml: 'XML', sh: 'Shell',
      pl: 'Perl', pm: 'Perl', conf: 'Config', txt: 'Plain Text'
    };
    return map[ext] || (ext ? ext.toUpperCase() : 'Plain Text');
  }

  public openAppMenu(): void {
    if (typeof this.state.openSidenav === 'function') {
      this.state.openSidenav();
    }
  }

  public closeAppMenu(): void {
    if (typeof this.state.closeSidenav === 'function') {
      this.state.closeSidenav();
    }
  }

  public onSidenavRepoChange(repoName: string): void {
    if (repoName) {
      this.activateWorkspace(repoName, false);
    }
  }

  private _orderedWorkspacesKey: string = '';
  private _orderedWorkspacesCache: WorkspaceState[] = [];

  public get orderedWorkspaces(): WorkspaceState[] {
    const db = (this.selectedDbConnection || '').toLowerCase();
    const links = this.getEffectiveLinks();
    const key = [
      db,
      this.memoryRepoName,
      this.localRepos.map(r => r.folderName).join(','),
      Object.keys(this.workspaceMap).sort().join(','),
      links.map(l => `${l.db}:${l.repo}:${l.role}`).join('|')
    ].join('#');

    if (key === this._orderedWorkspacesKey && this._orderedWorkspacesCache.length === Object.keys(this.workspaceMap).length) {
      return this._orderedWorkspacesCache;
    }

    this.syncWorkspacesFromLocalRepos();
    const list = Object.values(this.workspaceMap);
    const linkedRank = (folderName: string): number => {
      if (links.some(l => l.repo === folderName && l.db.toLowerCase() === db)) return 0;
      if (links.some(l => l.repo === folderName && l.db === '*')) return 1;
      if (folderName === this.memoryRepoName) return 2;
      return 3;
    };
    this._orderedWorkspacesCache = list.sort((a, b) => {
      const ra = linkedRank(a.folderName);
      const rb = linkedRank(b.folderName);
      if (ra !== rb) return ra - rb;
      return a.folderName.localeCompare(b.folderName);
    });
    this._orderedWorkspacesKey = [
      db,
      this.memoryRepoName,
      this.localRepos.map(r => r.folderName).join(','),
      Object.keys(this.workspaceMap).sort().join(','),
      links.map(l => `${l.db}:${l.repo}:${l.role}`).join('|')
    ].join('#');
    return this._orderedWorkspacesCache;
  }

  public getRepoRoleForCurrentDb(repoName: string): string | null {
    if (!repoName || repoName === this.memoryRepoName) return null;
    const db = (this.selectedDbConnection || '').toLowerCase();
    if (!db) return null;
    const links = this.getEffectiveLinks();
    const exact = links.find(l => l.repo === repoName && l.db.toLowerCase() === db);
    if (exact) return exact.role;
    const wild = links.find(l => l.repo === repoName && l.db === '*');
    if (wild) return wild.role;
    return null;
  }

  public isRepoLinkedToCurrentDb(repoName: string): boolean {
    return !!this.getRepoRoleForCurrentDb(repoName);
  }

  public syncWorkspacesFromLocalRepos(): void {
    const validNames = new Set<string>();
    for (const r of this.localRepos || []) {
      validNames.add(r.folderName);
      const existing = this.workspaceMap[r.folderName];
      if (existing) {
        existing.fullPath = r.fullPath;
        existing.isGitRepo = r.isGitRepo;
        existing.isMemoryRepo = r.isMemoryRepo || r.folderName === this.memoryRepoName;
        existing.hasRemote = r.hasRemote;
      } else {
        this.workspaceMap[r.folderName] = {
          folderName: r.folderName,
          fullPath: r.fullPath,
          isGitRepo: r.isGitRepo,
          isMemoryRepo: r.isMemoryRepo || r.folderName === this.memoryRepoName,
          hasRemote: r.hasRemote,
          expanded: r.folderName === this.selectedRepoFolder,
          loaded: false,
          loading: false,
          files: [],
          filteredFiles: [],
          treeNodes: [],
          dbMapData: null,
          gitStatus: null,
          gitFileStatusMap: {}
        };
      }
    }
    for (const key of Object.keys(this.workspaceMap)) {
      if (!validNames.has(key)) {
        delete this.workspaceMap[key];
      }
    }
  }

  public onNodeContextMenu(event: MouseEvent, trigger: MatMenuTrigger): void {
    event.preventDefault();
    event.stopPropagation();
    trigger.openMenu();
  }

  public toggleWorkspace(ws: WorkspaceState, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    ws.expanded = !ws.expanded;
    if (ws.expanded) {
      this.activateWorkspace(ws.folderName, !ws.loaded);
    }
    this.cdRef.detectChanges();
  }

  public activateWorkspace(repoName: string, forceReloadFiles: boolean = false): void {
    if (!repoName) return;
    this.syncWorkspacesFromLocalRepos();
    const ws = this.workspaceMap[repoName];
    const changed = this.selectedRepoFolder !== repoName;
    this.selectedRepoFolder = repoName;
    this.projectId = repoName;
    this.state.setSelectedRepo(repoName);
    if (ws) {
      ws.expanded = true;
    }

    if (ws && ws.loaded && !forceReloadFiles) {
      this.projectFiles = [...ws.files];
      this.filteredFiles = [...ws.filteredFiles];
      this.fileTreeNodes = ws.treeNodes;
      this.dbMapData = ws.dbMapData;
      this.gitStatus = ws.gitStatus;
      this.gitFileStatusMap = { ...ws.gitFileStatusMap };
      this.updateCurrentFileDbObjects();
      if (changed) {
        this.loadBranches();
        this.loadGitStatusForWorkspace(repoName);
      }
    } else {
      this.loadWorkspaceFiles(repoName, true);
    }
  }

  public loadWorkspaceFiles(repoName: string, setAsActive: boolean = false): void {
    if (!repoName) return;
    this.syncWorkspacesFromLocalRepos();
    const ws = this.workspaceMap[repoName];
    if (ws) {
      ws.loading = true;
    }
    this.restService.listGitFiles$(repoName).subscribe({
      next: (res) => {
        const files = res.files || [];
        if (ws) {
          ws.files = files;
          ws.loaded = true;
          ws.loading = false;
          this.applyFileFilterForWorkspace(ws);
        }
        if (setAsActive || repoName === this.selectedRepoFolder) {
          this.projectFiles = files;
          if (ws) {
            this.filteredFiles = [...ws.filteredFiles];
            this.fileTreeNodes = ws.treeNodes;
          } else {
            this.applyFileFilterForActiveOnly();
          }
          const paramFile = this.route.snapshot.queryParams['file'];
          if (paramFile && this.projectFiles.includes(paramFile)) {
            this.selectedFilePath = paramFile;
          }
          this.loadBranches();
          const activeTabAlreadyLoaded =
            this.selectedFilePath &&
            this.activeTab &&
            this.activeTab.repo === repoName &&
            this.activeTab.path === this.selectedFilePath &&
            this.activeTab.loaded;
          if (this.selectedFilePath && this.projectFiles.includes(this.selectedFilePath) && !activeTabAlreadyLoaded) {
            this.openFile(this.selectedFilePath);
          } else {
            this.isLoading = false;
          }
        }
        this.loadDbMapDataForWorkspace(repoName);
        this.loadGitStatusForWorkspace(repoName);
        this.cdRef.detectChanges();
      },
      error: (err) => {
        if (ws) {
          ws.loading = false;
        }
        this.setStatus(`Error loading files for repository '${repoName}': ${err.message}`, true);
        this.isLoading = false;
      }
    });
  }

  public loadDbMapDataForWorkspace(repoName: string): void {
    if (!repoName) return;
    const ws = this.workspaceMap[repoName];
    if (typeof this.restService.getProjectCodeMap$ === 'function') {
      this.restService.getProjectCodeMap$(repoName, this.selectedDbConnection || undefined).subscribe({
        next: (mapData) => {
          if (ws) {
            ws.dbMapData = mapData || null;
            this.applyFileFilterForWorkspace(ws);
          }
          if (repoName === this.selectedRepoFolder) {
            this.dbMapData = mapData || null;
            this.updateCurrentFileDbObjects();
            this.rebuildFileTree();
          }
          this.cdRef.detectChanges();
        },
        error: () => {
          if (ws) {
            ws.dbMapData = null;
            this.applyFileFilterForWorkspace(ws);
          }
          if (repoName === this.selectedRepoFolder) {
            this.dbMapData = null;
            this.updateCurrentFileDbObjects();
            this.rebuildFileTree();
          }
        }
      });
    }
  }

  public loadGitStatusForWorkspace(repoName: string): void {
    if (!repoName || typeof this.restService.getGitStatus$ !== 'function') return;
    const ws = this.workspaceMap[repoName];
    this.restService.getGitStatus$(repoName).subscribe({
      next: (status) => {
        const map: Record<string, string> = {};
        if (status && Array.isArray(status.files)) {
          for (const f of status.files) {
            map[f.path] = f.status === '?' ? 'U' : f.status;
          }
        }
        if (ws) {
          ws.gitStatus = status;
          ws.gitFileStatusMap = map;
          ws.hasRemote = !!status?.hasRemote;
          this.applyFileFilterForWorkspace(ws);
        }
        if (repoName === this.selectedRepoFolder) {
          this.gitStatus = status;
          this.gitFileStatusMap = map;
          this.rebuildFileTree();
        }
        this.cdRef.detectChanges();
      },
      error: () => {
        if (ws) {
          ws.gitStatus = null;
          ws.gitFileStatusMap = {};
        }
        if (repoName === this.selectedRepoFolder) {
          this.gitStatus = null;
          this.gitFileStatusMap = {};
        }
      }
    });
  }

  public applyFileFilterForWorkspace(ws: WorkspaceState): void {
    if (!this.fileFilterQuery) {
      ws.filteredFiles = [...ws.files];
    } else {
      const q = this.fileFilterQuery.toLowerCase();
      ws.filteredFiles = ws.files.filter(f => {
        if (f.toLowerCase().includes(q)) return true;
        if (ws.dbMapData && ws.dbMapData.files && ws.dbMapData.files[f]) {
          return ws.dbMapData.files[f].some((obj: string) => obj.toLowerCase().includes(q));
        }
        return false;
      });
    }
    ws.treeNodes = this.buildFileTreeForData(ws.filteredFiles, ws.dbMapData, ws.gitFileStatusMap);
    if (this.selectedRepoFolder === ws.folderName && this.selectedFilePath) {
      this.expandPathInNodes(ws.treeNodes, this.selectedFilePath);
    }
  }

  public openFileInWorkspace(
    repoName: string,
    filePath: string,
    mode: 'editor' | 'diff' = 'editor',
    mdModeOverride?: 'edit' | 'split' | 'preview'
  ): void {
    if (!repoName || !filePath) return;
    this.snapshotActiveTabBuffer();
    this.activeCompare = null;
    this.activeAiDiff = null;
    if (this.selectedRepoFolder !== repoName) {
      this.activateWorkspace(repoName, false);
    }
    const modeChanged = this.viewMode !== mode;
    if (modeChanged) {
      this.viewMode = mode;
    }
    this.openFile(filePath, { mdMode: mdModeOverride, forceReload: mode === 'diff' });
    if (modeChanged) {
      this.cdRef.detectChanges();
      setTimeout(() => {
        if (this.isDestroyed) return;
        this.initMonaco();
        if (this.monacoEditor) {
          this.monacoEditor.layout();
        } else if (this.diffEditor) {
          this.diffEditor.layout();
        }
      }, 0);
    }
  }

  public selectForCompare(repoName: string, filePath: string): void {
    this.compareSource = { repo: repoName, path: filePath };
    this.setStatus(`Selected '${repoName}/${filePath}' for compare`, false);
    this.snackBar.open(`Selected '${filePath.split('/').pop()}' for compare. Use any file's menu → Compare with Selected.`, 'Dismiss', { duration: 4000 });
    this.cdRef.detectChanges();
  }

  public compareWithSelected(targetRepo: string, targetPath: string): void {
    if (!this.compareSource) return;
    const leftRepo = this.compareSource.repo;
    const leftPath = this.compareSource.path;
    this.isLoading = true;
    this.setStatus(`Comparing ${leftRepo}/${leftPath} with ${targetRepo}/${targetPath}...`, false);

    forkJoin({
      left: this.restService.getGitFile$(leftRepo, leftPath).pipe(catchError(() => of({ content: '' }))),
      right: this.restService.getGitFile$(targetRepo, targetPath).pipe(catchError(() => of({ content: '' })))
    }).subscribe({
      next: ({ left, right }) => {
        this.activeCompare = { leftRepo, leftPath, rightRepo: targetRepo, rightPath: targetPath };
        this.selectedRepoFolder = targetRepo;
        this.projectId = targetRepo;
        this.selectedFilePath = targetPath;
        this.originalContent = left?.content || '';
        this.modifiedContent = right?.content || '';
        this.viewMode = 'diff';
        this.initMonaco();
        try {
          this.updateDiffEditorModels();
        } catch (e) {
          console.error('Error updating compare diff models:', e);
        }
        this.isLoading = false;
        this.setStatus(`Comparing ${leftRepo}/${leftPath} ↔ ${targetRepo}/${targetPath}`, false);
        this.cdRef.detectChanges();
      },
      error: (err) => {
        this.isLoading = false;
        this.setStatus(`Compare failed: ${err.message}`, true);
      }
    });
  }

  public clearCustomCompare(): void {
    this.activeCompare = null;
    if (this.selectedFilePath) {
      this.loadFileContent();
    }
    this.cdRef.detectChanges();
  }

  public startNewFileInWorkspace(repoName: string, folderPrefix: string = ''): void {
    this.activateWorkspace(repoName, false);
    this.showNewFileInput = true;
    this.newFilePath = folderPrefix ? `${folderPrefix.replace(/\/+$/, '')}/` : '';
    setTimeout(() => {
      this.newFileInputRef?.nativeElement?.focus();
    }, 50);
  }

  public quickLinkRepoToCurrentDb(repoName: string, role: string = 'app'): void {
    if (!this.selectedDbConnection || !repoName || repoName === this.memoryRepoName) return;
    if (typeof this.restService.saveGitAssociation$ === 'function') {
      this.restService.saveGitAssociation$(this.selectedDbConnection, repoName, role).subscribe({
        next: (res) => {
          this.associations = res.links || [];
          if (typeof this.state.setAssociations === 'function') {
            this.state.setAssociations(this.associations);
          }
          this.setStatus(`Linked '${repoName}' to '${this.selectedDbConnection}' (${role})`, false);
          this.loadGitStatusForWorkspace(this.memoryRepoName);
          this.cdRef.detectChanges();
        },
        error: (err) => this.setStatus(`Failed to link repository: ${err.error?.error || err.message}`, true)
      });
    }
  }

  public quickUnlinkRepoFromCurrentDb(repoName: string): void {
    if (!this.selectedDbConnection || !repoName) return;
    if (typeof this.restService.deleteGitAssociation$ === 'function') {
      this.restService.deleteGitAssociation$(this.selectedDbConnection, repoName).subscribe({
        next: (res) => {
          this.associations = res.links || [];
          if (typeof this.state.setAssociations === 'function') {
            this.state.setAssociations(this.associations);
          }
          this.setStatus(`Unlinked '${repoName}' from '${this.selectedDbConnection}'`, false);
          this.loadGitStatusForWorkspace(this.memoryRepoName);
          this.cdRef.detectChanges();
        },
        error: (err) => this.setStatus(`Failed to unlink repository: ${err.error?.error || err.message}`, true)
      });
    }
  }

  public openAssociationsDialogForRepo(repoName?: string): void {
    const dialogRef = this.dialog.open(GitAssociationsDialogComponent, {
      width: '680px',
      data: {
        databases: this.dbEndpoints,
        repos: this.localRepos,
        links: this.associations,
        defaultDb: this.selectedDbConnection,
        defaultRepo: repoName || this.selectedRepoFolder
      }
    });

    dialogRef.afterClosed().subscribe(res => {
      if (res?.updated && Array.isArray(res.links)) {
        this.associations = res.links;
        if (typeof this.state.setAssociations === 'function') {
          this.state.setAssociations(res.links);
        }
        this.loadGitStatusForWorkspace(this.memoryRepoName);
        this.cdRef.detectChanges();
      }
    });
  }

  public explainFileFromMenu(repoName: string, filePath: string): void {
    this.openFileInWorkspace(repoName, filePath, 'editor');
    setTimeout(() => this.triggerExplainCode(), 100);
  }

  private clearRepoAiSnapshots(repo: string, paths?: string[]): void {
    if (!repo) return;
    if (typeof this.state.clearLatestAiFileChangesForRepo === 'function') {
      this.state.clearLatestAiFileChangesForRepo(repo, paths);
    } else if (Array.isArray(paths) && typeof this.state.clearLatestAiFileChange === 'function') {
      for (const p of paths) {
        this.state.clearLatestAiFileChange(repo, p);
      }
    }
    const pathSet = Array.isArray(paths) && paths.length > 0 ? new Set(paths) : null;
    for (const tab of this.openTabs) {
      if (tab.repo === repo && (!pathSet || pathSet.has(tab.path))) {
        tab.aiDiff = null;
      }
    }
    if (this.activeAiDiff && (this.activeAiDiff.repo || this.selectedRepoFolder) === repo) {
      if (!pathSet || pathSet.has(this.activeAiDiff.path)) {
        this.activeAiDiff = null;
      }
    }
  }

  private invalidateRepoTabsAfterBranchChange(repo: string): void {
    if (!repo) return;
    this.clearRepoAiSnapshots(repo);
    let dirtyCount = 0;
    for (const tab of this.openTabs) {
      if (tab.repo !== repo) continue;
      if (tab.isDirty) {
        dirtyCount++;
      } else {
        tab.loaded = false;
        this.disposeTabMonacoModel(tab.repo, tab.path);
      }
    }
    if (dirtyCount > 0) {
      this.snackBar.open(
        `Preserved ${dirtyCount} unsaved tab buffer(s) after branch switch; clean tabs will reload from the new branch.`,
        'Dismiss',
        { duration: 5000 }
      );
    }
  }

  public onTabKeydown(event: KeyboardEvent, index: number, tab: OpenEditorTab): void {
    const key = event.key;
    if (key === 'Enter' || key === ' ') {
      event.preventDefault();
      this.activateTab(tab);
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key) || this.openTabs.length === 0) {
      return;
    }
    event.preventDefault();
    let nextIndex = index;
    if (key === 'ArrowRight') {
      nextIndex = (index + 1) % this.openTabs.length;
    } else if (key === 'ArrowLeft') {
      nextIndex = (index - 1 + this.openTabs.length) % this.openTabs.length;
    } else if (key === 'Home') {
      nextIndex = 0;
    } else if (key === 'End') {
      nextIndex = this.openTabs.length - 1;
    }
    const nextTab = this.openTabs[nextIndex];
    if (nextTab) {
      this.activateTab(nextTab);
      setTimeout(() => {
        const currentEl = event.currentTarget as HTMLElement | null;
        const container = currentEl?.parentElement;
        const tabEls = container ? Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')) : [];
        tabEls[nextIndex]?.focus();
      }, 0);
    }
  }

  public discardFileFromMenu(repoName: string, filePath: string): void {
    if (!confirm(`Discard uncommitted changes to '${filePath}' in '${repoName}'?`)) {
      return;
    }
    this.restService.discardGitFile$(repoName, filePath).subscribe({
      next: () => {
        this.clearRepoAiSnapshots(repoName, [filePath]);
        const tab = this.openTabs.find(t => t.key === this.makeTabKey(repoName, filePath));
        if (tab) {
          tab.isDirty = false;
          tab.loaded = false;
          this.disposeTabMonacoModel(repoName, filePath);
        }
        this.setStatus(`Discarded changes to '${filePath}'`, false);
        this.loadWorkspaceFiles(repoName, repoName === this.selectedRepoFolder);
        if (repoName === this.selectedRepoFolder && filePath === this.selectedFilePath) {
          this.loadFileContent();
        }
      },
      error: (err) => {
        this.setStatus(`Failed to discard changes: ${err.error?.error || err.message}`, true);
      }
    });
  }

  public renameFileFromMenu(repoName: string, filePath: string): void {
    if (!repoName || !filePath) return;
    const proposed = prompt(`Rename or move '${filePath}' in '${repoName}':`, filePath);
    if (proposed === null) {
      return;
    }
    const newPath = proposed.trim().replace(/^[\\\/]+/, '').replace(/\\/g, '/');
    if (!newPath) {
      this.setStatus('Please enter a valid file path.', true);
      return;
    }
    if (newPath === filePath) {
      return;
    }
    if (newPath.split('/').includes('..') || newPath.split('/').includes('.git')) {
      this.setStatus("New file path cannot contain '..' or '.git'.", true);
      return;
    }

    this.isLoading = true;
    this.setStatus(`Renaming '${filePath}' to '${newPath}'...`, false);
    this.restService.renameGitFile$(repoName, filePath, newPath).subscribe({
      next: () => {
        this.isLoading = false;
        if (this.compareSource && this.compareSource.repo === repoName && this.compareSource.path === filePath) {
          this.compareSource = { repo: repoName, path: newPath };
        }
        const oldKey = this.makeTabKey(repoName, filePath);
        const renamedTab = this.openTabs.find(t => t.key === oldKey);
        if (renamedTab) {
          this.disposeTabMonacoModel(repoName, filePath);
          const newKey = this.makeTabKey(repoName, newPath);
          const parts = newPath.split('/');
          renamedTab.key = newKey;
          renamedTab.path = newPath;
          renamedTab.name = parts[parts.length - 1] || newPath;
          renamedTab.isMarkdown = newPath.toLowerCase().endsWith('.md') || newPath.toLowerCase().endsWith('.markdown');
          if (this.activeTabKey === oldKey) {
            this.activeTabKey = newKey;
          }
        }
        const wasOpen = repoName === this.selectedRepoFolder && filePath === this.selectedFilePath;
        if (wasOpen) {
          this.selectedFilePath = newPath;
          this.state.setLastSelectedFile(newPath, repoName);
        }
        this.setStatus(`Renamed '${filePath}' to '${newPath}'`, false);
        this.snackBar.open(`Renamed to '${newPath}'`, 'Dismiss', { duration: 4000 });
        this.loadWorkspaceFiles(repoName, repoName === this.selectedRepoFolder);
        if (wasOpen) {
          this.loadFileContent();
        }
        this.cdRef.detectChanges();
      },
      error: (err) => {
        this.isLoading = false;
        const msg = err.error?.error || err.message || 'Rename failed';
        this.setStatus(`Failed to rename file: ${msg}`, true);
        this.snackBar.open(`Rename failed: ${msg}`, 'Dismiss', { duration: 5000 });
      }
    });
  }

  public trackByWorkspaceName(index: number, ws: WorkspaceState): string {
    return ws ? ws.folderName : String(index);
  }

  public get isMemoryRepoSelected(): boolean {
    return !!this.selectedRepoFolder && this.selectedRepoFolder === this.memoryRepoName;
  }

  public get dirtyFileCount(): number {
    return this.gitStatus?.files?.length || 0;
  }

  public get aheadCount(): number {
    return this.gitStatus?.ahead || 0;
  }

  public get behindCount(): number {
    return this.gitStatus?.behind || 0;
  }

  public get hasConfiguredRemote(): boolean {
    return !!(this.gitStatus?.hasRemote);
  }

  private _repoListsKey: string = '';
  private _linkedReposCache: Array<{ folderName: string; role?: string; isMemoryRepo?: boolean }> = [];
  private _otherReposCache: Array<{ folderName: string; isMemoryRepo?: boolean }> = [];
  private _dbListsKey: string = '';
  private _linkedDbsCache: Array<{ endpoint: string; description: string; role?: string }> = [];
  private _otherDbsCache: Array<{ endpoint: string; description: string }> = [];

  private ensureRepoListsCached(): void {
    const db = (this.selectedDbConnection || '').toLowerCase();
    const links = this.getEffectiveLinks();
    const key = [
      db,
      this.localRepos.map(r => `${r.folderName}:${r.isMemoryRepo ? 1 : 0}`).join(','),
      links.map(l => `${l.db}:${l.repo}:${l.role}`).join('|')
    ].join('#');
    if (key === this._repoListsKey) return;
    this._repoListsKey = key;

    if (!db) {
      this._linkedReposCache = [];
      this._otherReposCache = this.localRepos.map(r => ({ folderName: r.folderName, isMemoryRepo: r.isMemoryRepo }));
      return;
    }

    const matchingLinks = links.filter(l => l.db.toLowerCase() === db || l.db === '*');
    const repoMap = new Map<string, string>();
    matchingLinks.forEach(l => {
      if (!repoMap.has(l.repo) || l.db !== '*') {
        repoMap.set(l.repo, l.role);
      }
    });
    this._linkedReposCache = this.localRepos
      .filter(r => repoMap.has(r.folderName))
      .map(r => ({ folderName: r.folderName, role: repoMap.get(r.folderName), isMemoryRepo: r.isMemoryRepo }));
    const linkedSet = new Set(this._linkedReposCache.map(r => r.folderName));
    this._otherReposCache = this.localRepos
      .filter(r => !linkedSet.has(r.folderName))
      .map(r => ({ folderName: r.folderName, isMemoryRepo: r.isMemoryRepo }));
  }

  private ensureDbListsCached(): void {
    const repo = this.selectedRepoFolder || '';
    const isMem = this.isMemoryRepoSelected;
    const links = this.getEffectiveLinks();
    const key = [
      repo,
      isMem ? '1' : '0',
      this.dbEndpoints.map(d => `${d.endpoint}:${d.description}`).join(','),
      links.map(l => `${l.db}:${l.repo}:${l.role}`).join('|')
    ].join('#');
    if (key === this._dbListsKey) return;
    this._dbListsKey = key;

    if (!repo || isMem) {
      this._linkedDbsCache = [];
      this._otherDbsCache = this.dbEndpoints.slice();
      return;
    }

    const repoLinks = links.filter(l => l.repo === repo);
    const hasWildcard = repoLinks.some(l => l.db === '*');
    const dbRoleMap = new Map<string, string>();
    repoLinks.forEach(l => dbRoleMap.set(l.db.toLowerCase(), l.role));
    this._linkedDbsCache = this.dbEndpoints
      .filter(ep => hasWildcard || dbRoleMap.has(ep.endpoint.toLowerCase()))
      .map(ep => ({
        ...ep,
        role: dbRoleMap.get(ep.endpoint.toLowerCase()) || (hasWildcard ? 'dba' : undefined)
      }));
    const linkedSet = new Set(this._linkedDbsCache.map(d => d.endpoint));
    this._otherDbsCache = this.dbEndpoints.filter(ep => !linkedSet.has(ep.endpoint));
  }

  public get linkedReposForCurrentDb(): Array<{ folderName: string; role?: string; isMemoryRepo?: boolean }> {
    this.ensureRepoListsCached();
    return this._linkedReposCache;
  }

  public get otherReposForCurrentDb(): Array<{ folderName: string; isMemoryRepo?: boolean }> {
    this.ensureRepoListsCached();
    return this._otherReposCache;
  }

  public get linkedDbEndpointsForCurrentRepo(): Array<{ endpoint: string; description: string; role?: string }> {
    this.ensureDbListsCached();
    return this._linkedDbsCache;
  }

  public get otherDbEndpointsForCurrentRepo(): Array<{ endpoint: string; description: string }> {
    this.ensureDbListsCached();
    return this._otherDbsCache;
  }

  private getEffectiveLinks(): Array<{ db: string; repo: string; role: string }> {
    if (this.associations && this.associations.length > 0) {
      return this.associations;
    }
    const legacy = this.getDbRepoAssociations().dbToRepo;
    return Object.keys(legacy).map(db => ({ db, repo: legacy[db], role: 'app' }));
  }

  public selectedDbConnection: string = 'pdb21';
  private _selectedRepoFolder: string = '';
  public get selectedRepoFolder(): string {
    return this._selectedRepoFolder;
  }
  public set selectedRepoFolder(val: string) {
    if (this._selectedRepoFolder !== val) {
      this._selectedRepoFolder = val;
      this.selectedFolderPath = '';
    }
  }

  public cloneRemoteUrl: string = '';
  public cloneFolderName: string = '';
  public showCloneForm: boolean = false;

  public viewMode: 'editor' | 'diff' | 'migration' = 'editor';
  private lastRouteModeParam: string | null = null;
  public localRepoNames: string[] = [];
  public migrationInitialSchema: string = '';
  public projectFiles: string[] = [];
  public filteredFiles: string[] = [];
  public fileTreeNodes: FileTreeNode[] = [];
  public fileFilterQuery: string = '';

  public activeFileContent: string = '';
  public originalContent: string = '';
  public modifiedContent: string = '';

  public branchName: string = 'visulate/modernize';
  public currentBranch: string = '';
  public availableBranches: string[] = [];
  public newBranchName: string = '';
  public newBranchBase: string = '';
  public newBranchPullRebase: boolean = true;
  public showNewBranchInput: boolean = false;
  public newFilePath: string = '';
  public showNewFileInput: boolean = false;
  @ViewChild('newFileInputRef', { static: false }) newFileInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('confirmDeleteDialog', { static: false }) confirmDeleteDialog?: TemplateRef<any>;
  @ViewChild('newBranchDialog', { static: true }) newBranchDialog?: TemplateRef<any>;
  private activeNewBranchDialogRef: any = null;
  @ViewChild('workbenchToolbarTpl', { static: true }) workbenchToolbarTpl?: TemplateRef<any>;
  @ViewChild('workbenchSidenavTpl', { static: true }) workbenchSidenavTpl?: TemplateRef<any>;
  public commitMessage: string = 'Update codebase and OKF memory documentation';
  public statusMessage: string = '';
  public isError: boolean = false;
  public isLoading: boolean = false;
  public monacoLoaded: boolean = false;

  // DB Dependency Map Data (.okf/oracle-code-map.json)
  public dbMapData: any = null;
  public currentFileDbObjects: string[] = [];
  public activeDbObjectDetails: any = null;

  // Right sidebar tab state: 'ai' | 'context'
  public rightPanelTab: 'ai' | 'context' = 'ai';
  public rightPanelHidden: boolean = false;
  public selectedFolderPath: string = '';
  @ViewChild('chatComp', { static: false }) public chatComponent?: any;

  // Editor Word Wrap & Markdown Previewer
  public isWordWrap: boolean = false;
  public mdViewMode: 'edit' | 'split' | 'preview' = 'edit';
  public markdownPreviewContent: string = '';

  public get isMarkdownFile(): boolean {
    if (!this.selectedFilePath) return false;
    const lower = this.selectedFilePath.toLowerCase();
    return lower.endsWith('.md') || lower.endsWith('.markdown');
  }

  public toggleWordWrap(): void {
    this.isWordWrap = !this.isWordWrap;
    const wrapOption = this.isWordWrap ? 'on' : 'off';
    if (this.monacoEditor) {
      this.monacoEditor.updateOptions({ wordWrap: wrapOption });
    }
    if (this.diffEditor) {
      this.diffEditor.updateOptions({ wordWrap: wrapOption });
    }
    try {
      localStorage.setItem('monaco_word_wrap', this.isWordWrap ? 'true' : 'false');
    } catch (e) { }
    this.cdRef.detectChanges();
  }

  public setMarkdownPreview(raw: string): void {
    const text = raw || '';
    // Strip leading YAML frontmatter block (---\n...\n---) from rendered preview only
    this.markdownPreviewContent = text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
  }

  public setMdViewMode(mode: 'edit' | 'split' | 'preview'): void {
    this.mdViewMode = mode;
    if (this.activeTab && this.activeTab.isMarkdown) {
      this.activeTab.mdViewMode = mode;
    }
    if (this.monacoEditor) {
      const editorVal = this.monacoEditor.getValue();
      this.activeFileContent = editorVal;
      if (this.activeTab) {
        this.activeTab.content = editorVal;
        if (this.activeTab.loaded) {
          this.activeTab.isDirty = this.activeTab.content !== this.activeTab.savedContent;
        }
      }
      this.setMarkdownPreview(editorVal);
    } else {
      this.setMarkdownPreview(this.activeFileContent || '');
    }
    this.cdRef.detectChanges();
    if (mode === 'edit' || mode === 'split') {
      setTimeout(() => {
        if (this.isDestroyed) return;
        if (this.monacoLoaded || typeof monaco !== 'undefined') {
          this.initMonaco();
        }
        if (this.monacoEditor) {
          if (!this.monacoEditor.getValue() && this.activeFileContent) {
            this.updateSingleEditorModel();
          }
          this.monacoEditor.layout();
        }
      }, 0);
    }
  }

  public handleMarkdownPreviewClick(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    const anchor = target.tagName === 'A' ? target : target.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (!href) return;

    // External or mailto link
    if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:')) {
      anchor.setAttribute('target', '_blank');
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    // In-page hash anchor
    if (href.startsWith('#')) {
      const elem = document.getElementById(href.substring(1));
      elem?.scrollIntoView({ behavior: 'smooth' });
      return;
    }

    let targetPath = href.split(/[?#]/, 1)[0];
    if (href.includes('file=')) {
      const match = href.match(/[?&]file=([^&#]+)/);
      if (match) {
        targetPath = decodeURIComponent(match[1]);
      }
    }

    if (!targetPath || targetPath.startsWith('/workbench')) {
      return;
    }

    // Resolve relative path against current open file
    if (this.selectedFilePath && !targetPath.startsWith('/')) {
      const currentDir = this.selectedFilePath.includes('/')
        ? this.selectedFilePath.substring(0, this.selectedFilePath.lastIndexOf('/'))
        : '';
      const combined = currentDir ? `${currentDir}/${targetPath}` : targetPath;
      const parts = combined.split('/');
      const stack: string[] = [];
      for (const p of parts) {
        if (p === '.' || !p) continue;
        if (p === '..') {
          if (stack.length > 0) stack.pop();
        } else {
          stack.push(p);
        }
      }
      targetPath = stack.join('/');
    } else {
      targetPath = targetPath.replace(/^\/+/, '');
    }

    this.openFile(targetPath);
  }

  public get selectedNodeDir(): string {
    if (this.selectedFolderPath) {
      return this.selectedFolderPath;
    }
    if (this.selectedFilePath && this.selectedFilePath.includes('/')) {
      return this.selectedFilePath.substring(0, this.selectedFilePath.lastIndexOf('/'));
    }
    return '';
  }

  public toggleFolder(node: FileTreeNode, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    node.expanded = !node.expanded;
    this.selectedFolderPath = node.path;
    this.cdRef.detectChanges();
  }

  public selectFolder(folderPath: string, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    this.selectedFolderPath = (this.selectedFolderPath === folderPath) ? '' : folderPath;
    this.cdRef.detectChanges();
  }

  public triggerReadmeForNode(nodePath: string, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    this.selectedFolderPath = nodePath;
    this.triggerReadmeGeneration('selected');
  }

  private layoutEditorsSoon(): void {
    setTimeout(() => {
      if (this.isDestroyed) return;
      if (this.monacoEditor) {
        this.monacoEditor.layout();
      }
      if (this.diffEditor) {
        this.diffEditor.layout();
      }
    }, 0);
  }

  public setRightPanelTab(tab: 'ai' | 'context'): void {
    const wasHidden = this.rightPanelHidden;
    this.rightPanelTab = tab;
    this.rightPanelHidden = false;
    this.cdRef.detectChanges();
    if (wasHidden) {
      this.layoutEditorsSoon();
    }
  }

  public toggleRightPanelHidden(): void {
    this.rightPanelHidden = !this.rightPanelHidden;
    this.cdRef.detectChanges();
    this.layoutEditorsSoon();
  }

  public showRightPanel(tab?: 'ai' | 'context'): void {
    const wasHidden = this.rightPanelHidden;
    if (tab) {
      this.rightPanelTab = tab;
    }
    this.rightPanelHidden = false;
    this.cdRef.detectChanges();
    if (wasHidden) {
      this.layoutEditorsSoon();
    }
  }

  public toggleFullScreenChat(): void {
    if (this.chatComponent && typeof this.chatComponent.toggleFullScreen === 'function') {
      this.chatComponent.toggleFullScreen();
    }
  }

  private _aiContextCache: any = null;
  private _aiContextKey: string = '';
  private _aiObjectCache: any = null;
  private _aiObjectKey: string = '';

  get workbenchAiContext(): any {
    const dbObjs = this.currentFileDbObjects || [];
    const contentSlice = this.activeFileContent ? this.activeFileContent.slice(0, 4000) : '';
    const key = `${this.selectedDbConnection}|${this.selectedRepoFolder}|${this.currentBranch}|${this.selectedFilePath}|${this.selectedNodeDir}|${dbObjs.join(',')}|${contentSlice.length}:${contentSlice.slice(0, 64)}`;
    if (this._aiContextCache && key === this._aiContextKey && this._aiContextCache.activeFileContent === contentSlice) {
      return this._aiContextCache;
    }
    this._aiContextKey = key;
    this._aiContextCache = {
      endpoint: this.selectedDbConnection,
      projectId: this.selectedRepoFolder,
      branch: this.currentBranch,
      activeFile: this.selectedFilePath,
      selectedDirectory: this.selectedNodeDir,
      fileDbObjects: dbObjs,
      activeFileContent: contentSlice
    };
    return this._aiContextCache;
  }

  get workbenchAiObject(): any {
    const filename = this.selectedFilePath ? this.selectedFilePath.split('/').pop() : '';
    const dbObjs = this.currentFileDbObjects || [];
    const key = `${filename || this.selectedRepoFolder}|${this.selectedFilePath}|${dbObjs.join(',')}`;
    if (this._aiObjectCache && key === this._aiObjectKey) {
      return this._aiObjectCache;
    }
    this._aiObjectKey = key;
    this._aiObjectCache = {
      objectName: filename || this.selectedRepoFolder,
      filePath: this.selectedFilePath,
      fileDbObjects: dbObjs
    };
    return this._aiObjectCache;
  }

  public triggerBranchReview(): void {
    if (!this.selectedRepoFolder) {
      this.snackBar.open('Please select a Git repository first.', 'Close', { duration: 4000 });
      return;
    }
    this.showRightPanel('ai');
    const branchLabel = this.currentBranch ? ` on branch '${this.currentBranch}'` : '';
    const prompt =
      `Using the Design & Code Review Agent, perform a senior architect review of all changes in repository ` +
      `'${this.selectedRepoFolder}'${branchLabel}. Summarize the changes, identify cross-file/design inconsistencies, ` +
      `unused or redundant files, and security vulnerabilities, and recommend prioritized fixes.`;
    if (this.chatComponent) {
      this.chatComponent.sendMessage(prompt);
    } else {
      this.state.addMessage({ user: 'You', text: prompt });
    }
  }

  public triggerReadmeGeneration(scope: 'selected' | 'repo' | 'directory' = 'selected'): void {
    if (!this.selectedRepoFolder) {
      this.snackBar.open('Please select a Git repository first.', 'Close', { duration: 4000 });
      return;
    }
    this.showRightPanel('ai');

    const targetDir = (scope === 'repo') ? '' : this.selectedNodeDir;

    let prompt = '';
    if (targetDir) {
      prompt = `Please generate, validate, or update README files for directory '${targetDir}' (and its subdirectories bottom-up) in repository '${this.selectedRepoFolder}'. Read existing READMEs first, verify their content against actual files and indexed database dependencies, and correct where necessary.`;
    } else {
      prompt = `Please generate, validate, or update README files across repository '${this.selectedRepoFolder}' starting from the lowest directory up to the root. Read existing READMEs first, verify their content against actual files and indexed database dependencies, and correct where necessary.`;
    }

    if (this.chatComponent) {
      this.chatComponent.sendMessage(prompt);
    } else {
      this.state.addMessage({ user: 'You', text: prompt });
    }
  }

  public triggerExplainCode(): void {
    if (!this.selectedFilePath) {
      this.snackBar.open('Please select a file to explain.', 'Close', { duration: 4000 });
      return;
    }
    this.showRightPanel('ai');

    const depsStr = this.currentFileDbObjects && this.currentFileDbObjects.length > 0
      ? ` It references indexed database objects: ${this.currentFileDbObjects.join(', ')}.`
      : '';
    const prompt = `Please explain the function of the file '${this.selectedFilePath}' in repository '${this.selectedRepoFolder}'.${depsStr} What is its role and what are key considerations for maintenance or rewrites?`;

    if (this.chatComponent) {
      this.chatComponent.sendMessage(prompt);
    } else {
      this.state.addMessage({ user: 'You', text: prompt });
    }
  }

  private monacoEditor: any = null;
  private diffEditor: any = null;
  private editorHostEl: HTMLDivElement | null = null;
  private monacoModel: any = null;
  private originalModel: any = null;
  private modifiedModel: any = null;
  private resizeObserver: ResizeObserver | null = null;

  public showAuthAction: boolean = false;

  constructor(
    private restService: RestService,
    private state: StateService,
    private route: ActivatedRoute,
    private router: Router,
    private cdRef: ChangeDetectorRef,
    private dialog: MatDialog,
    private snackBar: MatSnackBar
  ) { }

  get isGitAuthenticated(): boolean {
    const auth = this.restService.getGitAuth();
    return !!(auth && (auth.token || auth.username));
  }

  public handleGitOperationError(operation: string, errorMsg: string): void {
    const isAuthError = !/permission denied|returned error: 403|http 403/i.test(errorMsg) &&
      /authentication failed|personal access token|could not read username|terminal prompts disabled|401/i.test(errorMsg);

    const displayMsg = isAuthError
      ? `${operation} failed: Remote repository authentication required. Configure your Personal Access Token in Git Auth.`
      : `${operation} failed: ${errorMsg}`;

    this.setStatus(displayMsg, true, isAuthError);

    if (isAuthError) {
      const snackRef = this.snackBar.open(
        `${operation} failed: Remote repository authentication required.`,
        'Set Git Token',
        { duration: 10000 }
      );
      snackRef.onAction().subscribe(() => {
        this.openGitAuthDialog();
      });
    } else {
      this.snackBar.open(`${operation} failed: ${errorMsg}`, 'Dismiss', { duration: 6000 });
    }
  }

  public openGitAuthDialog(): void {
    const dialogRef = this.dialog.open(GitAuthDialogComponent, {
      width: '620px',
      disableClose: false
    });

    dialogRef.afterClosed().subscribe(res => {
      if (res?.saved) {
        this.setStatus('Git session credentials saved for this browser session.', false);
        this.loadLocalRepos();
      } else if (res?.cleared) {
        this.setStatus('Git session credentials cleared.', false);
        this.loadLocalRepos();
      }
    });
  }

  ngOnInit(): void {
    try {
      this.isWordWrap = localStorage.getItem('monaco_word_wrap') === 'true';
    } catch (e) { }

    this.route.queryParams.pipe(takeUntil(this.destroy$)).subscribe(params => {
      const url = this.router.url || '';
      if (!url.includes('/workbench')) {
        return;
      }

      const prevDb = this.selectedDbConnection;
      const prevRepo = this.selectedRepoFolder;
      const dbParam = params['db'];
      const projectParam = params['projectId'];
      const modeParam = params['mode'];
      const schemaParam = params['schema'];

      if (dbParam) {
        this.selectedDbConnection = dbParam;
      }
      if (schemaParam) {
        this.migrationInitialSchema = schemaParam;
      }
      if (modeParam === 'migration' && modeParam !== this.lastRouteModeParam) {
        this.viewMode = 'migration';
      }
      this.lastRouteModeParam = modeParam || null;

      // Respect explicit projectId in URL (e.g. visulate-memory); only fall back to DB-linked repo when projectId is absent
      if (projectParam) {
        this.projectId = projectParam;
        this.selectedRepoFolder = projectParam;
      } else if (this.selectedDbConnection) {
        const associations = this.getDbRepoAssociations();
        const associatedRepo = associations.dbToRepo[this.selectedDbConnection];
        if (associatedRepo && this.localRepos.some(r => r.folderName === associatedRepo)) {
          this.selectedRepoFolder = associatedRepo;
          this.projectId = associatedRepo;
        }
      }

      if (params['file']) {
        const fileParam = params['file'];
        if (fileParam !== this.selectedFilePath || (projectParam && projectParam !== prevRepo)) {
          this.selectedFilePath = fileParam;
          this.state.setLastSelectedFile(fileParam, this.selectedRepoFolder || this.projectId);
          if (this.localRepos.length > 0) {
            this.openFile(fileParam);
          }
        }
      }

      // Only reload/sync workspace when DB or explicit repository actually changed (not on file open/close)
      if (this.localRepos.length > 0) {
        if (projectParam && projectParam !== prevRepo) {
          this.activateWorkspace(projectParam, false);
        } else if (!projectParam && dbParam && dbParam !== prevDb) {
          this.syncProjectAssociation();
        }
      }
    });

    if (this.state.isDarkMode$) {
      this.state.isDarkMode$.pipe(takeUntil(this.destroy$)).subscribe(isDark => {
        this.isDarkMode = isDark;
        this.updateMonacoTheme();
      });
    }

    if (this.state.currentContext$) {
      this.state.currentContext$.pipe(takeUntil(this.destroy$)).subscribe(ctxModel => {
        if (ctxModel && ctxModel.currentContext) {
          const db = ctxModel.currentContext.endpoint;
          if (!db) {
            return;
          }
          if (db !== this.selectedDbConnection) {
            this.selectedDbConnection = db;
            const associations = this.getDbRepoAssociations();
            const associatedRepo = associations.dbToRepo[db];
            if (associatedRepo && this.localRepos.some(r => r.folderName === associatedRepo)) {
              this.selectedRepoFolder = associatedRepo;
              this.projectId = associatedRepo;
              this.setStatus(`Switched to linked repository '${associatedRepo}' for database '${db}'`, false);
            }
            if ((this.router.url || '').includes('/workbench')) {
              this.syncProjectAssociation();
            }
          }
        }
      });
    }

    if (this.state.aiFileChanged$) {
      this.state.aiFileChanged$.pipe(takeUntil(this.destroy$)).subscribe(change => {
        this.handleAiFileChanged(change);
      });
    }

    if (this.state.openAiDiff$) {
      this.state.openAiDiff$.pipe(takeUntil(this.destroy$)).subscribe(change => {
        this.openAiFileDiff(change);
      });
    }

    if (this.state.openFileRequest$) {
      this.state.openFileRequest$.pipe(takeUntil(this.destroy$)).subscribe(req => {
        if (req?.path) {
          const targetRepo = req.repo || this.selectedRepoFolder || this.projectId;
          const isMd = req.path.toLowerCase().endsWith('.md') || req.path.toLowerCase().endsWith('.markdown');
          this.openFileInWorkspace(targetRepo, req.path, 'editor', isMd ? 'preview' : 'edit');
        }
      });
    }

    this.initWorkbenchData();
  }

  public initWorkbenchData(): void {
    this.isLoading = true;
    this.setStatus('Initializing Workbench & loading repository context...', false);

    const assoc$ = typeof this.restService.getGitAssociations$ === 'function'
      ? this.restService.getGitAssociations$().pipe(catchError(() => of({ version: 1, links: [] })))
      : of({ version: 1, links: [] });

    forkJoin({
      endpoints: this.restService.getDatabaseConnections$().pipe(catchError(() => of([]))),
      repos: this.restService.getLocalRepositories$().pipe(catchError(() => of({ baseDir: '', memoryRepoName: 'visulate-memory', repositories: [] }))),
      assoc: assoc$
    }).subscribe({
      next: ({ endpoints, repos, assoc }) => {
        if (Array.isArray(endpoints) && endpoints.length > 0) {
          this.dbEndpoints = endpoints.map((ep: any) => ({
            endpoint: ep.endpoint,
            description: ep.description || ep.endpoint,
            dbType: ep.dbType || 'oracle'
          }));
        }
        if (repos) {
          this.baseReposDir = repos.baseDir || '';
          if (repos.memoryRepoName) {
            this.memoryRepoName = repos.memoryRepoName;
            if (typeof this.state.setMemoryRepoName === 'function') {
              this.state.setMemoryRepoName(repos.memoryRepoName);
            }
          }
          this.localRepos = repos.repositories || [];
          this.localRepoNames = this.localRepos.map(r => r.folderName);
        }
        if (assoc && Array.isArray(assoc.links)) {
          this.associations = assoc.links;
          if (typeof this.state.setAssociations === 'function') {
            this.state.setAssociations(assoc.links);
          }
        }

        // 1. Resolve active database connection
        const currentCtxDb = this.state.getCurrentContext()?.endpoint;
        if (!this.selectedDbConnection) {
          if (currentCtxDb && this.dbEndpoints.some(e => e.endpoint === currentCtxDb)) {
            this.selectedDbConnection = currentCtxDb;
          } else if (this.dbEndpoints.length > 0) {
            this.selectedDbConnection = this.dbEndpoints[0].endpoint;
          }
        }

        // 2. Resolve associated repository for the selected database (M:N links, then legacy localStorage)
        const associatedRepo = this.resolvePrimaryRepoForDb(this.selectedDbConnection);

        if (associatedRepo && this.localRepos.some(r => r.folderName === associatedRepo)) {
          this.selectedRepoFolder = associatedRepo;
          this.projectId = associatedRepo;
        } else if (this.projectId && this.localRepos.some(r => r.folderName === this.projectId)) {
          this.selectedRepoFolder = this.projectId;
        } else if (this.selectedRepoFolder && this.localRepos.some(r => r.folderName === this.selectedRepoFolder)) {
          this.projectId = this.selectedRepoFolder;
        } else if (this.localRepos.length > 0) {
          this.selectedRepoFolder = this.localRepos[0].folderName;
          this.projectId = this.selectedRepoFolder;
        }

        this.syncProjectAssociation();
      },
      error: (err) => {
        this.setStatus(`Error loading workbench data: ${err.message}`, true);
        this.isLoading = false;
      }
    });
  }

  ngAfterViewInit(): void {
    Promise.resolve().then(() => {
      if (this.isDestroyed) return;
      if (this.workbenchToolbarTpl && typeof this.state.setWorkbenchToolbar === 'function') {
        this.state.setWorkbenchToolbar(this.workbenchToolbarTpl);
      }
      if (this.workbenchSidenavTpl && typeof this.state.setWorkbenchSidenav === 'function') {
        this.state.setWorkbenchSidenav(this.workbenchSidenavTpl);
      }
    });
    this.initMonaco();
    this.setupResizeObserver();
  }

  private setupResizeObserver(): void {
    if (typeof ResizeObserver !== 'undefined' && this.editorContainer?.nativeElement) {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.monacoEditor) {
          this.monacoEditor.layout();
        }
        if (this.diffEditor) {
          this.diffEditor.layout();
        }
      });
      this.resizeObserver.observe(this.editorContainer.nativeElement);
    }
  }

  ngOnDestroy(): void {
    this.isDestroyed = true;
    if (typeof this.state.setWorkbenchToolbar === 'function') {
      this.state.setWorkbenchToolbar(null);
    }
    if (typeof this.state.setWorkbenchSidenav === 'function') {
      this.state.setWorkbenchSidenav(null);
    }
    this.destroy$.next();
    this.destroy$.complete();
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    for (const tab of this.openTabs) {
      this.disposeTabMonacoModel(tab.repo, tab.path);
    }
    this.disposeEditors();
  }

  private disposeEditors(): void {
    if (this.monacoEditor) {
      this.monacoEditor.dispose();
      this.monacoEditor = null;
    }
    if (this.diffEditor) {
      this.diffEditor.dispose();
      this.diffEditor = null;
    }
    if (this.monacoModel) {
      this.monacoModel.dispose();
      this.monacoModel = null;
    }
    if (this.originalModel) {
      this.originalModel.dispose();
      this.originalModel = null;
    }
    if (this.modifiedModel && typeof this.modifiedModel.dispose === 'function') {
      this.modifiedModel.dispose();
      this.modifiedModel = null;
    }
    const containerEl = this.editorContainer?.nativeElement;
    if (typeof monaco !== 'undefined' && monaco?.editor) {
      try {
        if (typeof monaco.editor.getDiffEditors === 'function') {
          for (const ed of monaco.editor.getDiffEditors()) {
            const dom = typeof ed.getContainerDomNode === 'function' ? ed.getContainerDomNode() : null;
            if (!dom || !document.body.contains(dom) || (containerEl && containerEl.contains(dom))) {
              ed.dispose();
            }
          }
        }
        if (typeof monaco.editor.getEditors === 'function') {
          for (const ed of monaco.editor.getEditors()) {
            const dom = typeof ed.getDomNode === 'function' ? ed.getDomNode() : null;
            if (!dom || !document.body.contains(dom) || (containerEl && containerEl.contains(dom))) {
              ed.dispose();
            }
          }
        }
      } catch (_) { }
    }
    if (this.editorHostEl && this.editorHostEl.parentNode) {
      this.editorHostEl.parentNode.removeChild(this.editorHostEl);
    }
    this.editorHostEl = null;
    if (containerEl) {
      containerEl.innerHTML = '';
    }
  }

  public loadDbEndpoints(): void {
    this.restService.getDatabaseConnections$().subscribe({
      next: (endpoints) => {
        if (Array.isArray(endpoints) && endpoints.length > 0) {
          this.dbEndpoints = endpoints.map((ep: any) => ({
            endpoint: ep.endpoint,
            description: ep.description || ep.endpoint,
            dbType: ep.dbType || 'oracle'
          }));
          if (this.dbEndpoints.length > 0 && !this.selectedDbConnection) {
            const ctxDb = this.state.getCurrentContext()?.endpoint;
            this.selectedDbConnection = (ctxDb && this.dbEndpoints.some(e => e.endpoint === ctxDb))
              ? ctxDb
              : this.dbEndpoints[0].endpoint;
          }
          this.syncProjectAssociation();
        } else {
          this.fallbackLoadEndpoints();
        }
      },
      error: () => this.fallbackLoadEndpoints()
    });
  }

  private fallbackLoadEndpoints(): void {
    this.restService.getEndpoints$('*').subscribe({
      next: (res) => {
        if (res && res.databases) {
          this.dbEndpoints = res.databases.map((ep: any) => ({
            endpoint: ep.endpoint,
            description: ep.description || ep.endpoint,
            dbType: ep.dbType || 'oracle'
          }));
          if (this.dbEndpoints.length > 0 && !this.selectedDbConnection) {
            const ctxDb = this.state.getCurrentContext()?.endpoint;
            this.selectedDbConnection = (ctxDb && this.dbEndpoints.some(e => e.endpoint === ctxDb))
              ? ctxDb
              : this.dbEndpoints[0].endpoint;
          }
          this.syncProjectAssociation();
        }
      },
      error: (err) => console.warn('Error loading endpoints:', err)
    });
  }

  public loadLocalRepos(): void {
    this.restService.getLocalRepositories$().subscribe({
      next: (res) => {
        this.baseReposDir = res.baseDir || '';
        this.localRepos = res.repositories || [];
        this.localRepoNames = this.localRepos.map(r => r.folderName);
        const associations = this.getDbRepoAssociations();
        const associatedRepo = this.selectedDbConnection ? associations.dbToRepo[this.selectedDbConnection] : null;

        if (associatedRepo && this.localRepos.some(r => r.folderName === associatedRepo)) {
          this.selectedRepoFolder = associatedRepo;
          this.projectId = associatedRepo;
        } else if (!this.selectedRepoFolder && this.localRepos.length > 0) {
          this.selectedRepoFolder = this.localRepos[0].folderName;
          this.projectId = this.selectedRepoFolder;
        }
        this.syncProjectAssociation();
      },
      error: (err) => {
        this.setStatus(`Error discovering git repositories: ${err.message}`, true);
      }
    });
  }

  private getDbRepoAssociations(): { dbToRepo: Record<string, string> } {
    try {
      const stored = localStorage.getItem('visulate_db_repo_associations');
      if (stored) {
        const parsed = JSON.parse(stored);
        return {
          dbToRepo: parsed.dbToRepo || {}
        };
      }
    } catch (_) { }
    return { dbToRepo: {} };
  }

  private saveDbRepoAssociations(associations: { dbToRepo: Record<string, string> }): void {
    try {
      // Ensure only dbToRepo is saved in localStorage, removing any legacy repoToDb
      const toSave = {
        dbToRepo: associations.dbToRepo || {}
      };
      localStorage.setItem('visulate_db_repo_associations', JSON.stringify(toSave));
    } catch (e) {
      console.warn('Failed to save associations in localStorage', e);
    }
  }

  private resolvePrimaryRepoForDb(db?: string): string {
    if (!db) return '';
    const normDb = db.toLowerCase();
    const links = this.getEffectiveLinks();
    const exact = links.filter(l => l.db.toLowerCase() === normDb);
    if (exact.length > 0) {
      // Keep current repo if it is already one of the linked repos for this DB
      if (this.selectedRepoFolder && exact.some(l => l.repo === this.selectedRepoFolder)) {
        return this.selectedRepoFolder;
      }
      return exact[0].repo;
    }
    const wildcard = links.filter(l => l.db === '*');
    if (wildcard.length > 0) {
      if (this.selectedRepoFolder && wildcard.some(l => l.repo === this.selectedRepoFolder)) {
        return this.selectedRepoFolder;
      }
      return wildcard[0].repo;
    }
    return '';
  }

  public get isCurrentPairAssociated(): boolean {
    if (!this.selectedDbConnection || !this.selectedRepoFolder) return false;
    const normDb = this.selectedDbConnection.toLowerCase();
    const links = this.getEffectiveLinks();
    return links.some(
      l => l.repo === this.selectedRepoFolder && (l.db.toLowerCase() === normDb || l.db === '*')
    );
  }

  public openAssociationsDialog(): void {
    const dialogRef = this.dialog.open(GitAssociationsDialogComponent, {
      width: '680px',
      data: {
        databases: this.dbEndpoints,
        repos: this.localRepos,
        links: this.associations,
        defaultDb: this.selectedDbConnection,
        defaultRepo: this.selectedRepoFolder
      }
    });

    dialogRef.afterClosed().subscribe(res => {
      if (res?.updated && Array.isArray(res.links)) {
        this.associations = res.links;
        if (typeof this.state.setAssociations === 'function') {
          this.state.setAssociations(res.links);
        }
        this.loadGitStatus();
        this.cdRef.detectChanges();
      }
    });
  }

  public toggleDbRepoAssociation(): void {
    if (!this.selectedDbConnection || !this.selectedRepoFolder) {
      this.setStatus('Please select both a Database and a Git Repository before linking.', true);
      return;
    }

    if (typeof this.restService.saveGitAssociation$ === 'function' && typeof this.restService.deleteGitAssociation$ === 'function') {
      if (this.isCurrentPairAssociated) {
        this.restService.deleteGitAssociation$(this.selectedDbConnection, this.selectedRepoFolder).subscribe({
          next: (res) => {
            this.associations = res.links || [];
            if (typeof this.state.setAssociations === 'function') {
              this.state.setAssociations(this.associations);
            }
            this.setStatus(`Unlinked database '${this.selectedDbConnection}' from repository '${this.selectedRepoFolder}'`, false);
            this.loadGitStatus();
          },
          error: (err) => this.setStatus(`Failed to unlink: ${err.error?.error || err.message}`, true)
        });
      } else {
        this.restService.saveGitAssociation$(this.selectedDbConnection, this.selectedRepoFolder, 'app').subscribe({
          next: (res) => {
            this.associations = res.links || [];
            if (typeof this.state.setAssociations === 'function') {
              this.state.setAssociations(this.associations);
            }
            this.setStatus(`Linked database '${this.selectedDbConnection}' with repository '${this.selectedRepoFolder}'`, false);
            this.loadGitStatus();
          },
          error: (err) => this.setStatus(`Failed to link: ${err.error?.error || err.message}`, true)
        });
      }
      return;
    }

    // Legacy localStorage fallback (used by older unit tests that don't mock association endpoints)
    const associations = this.getDbRepoAssociations();
    if (this.isCurrentPairAssociated) {
      delete associations.dbToRepo[this.selectedDbConnection];
      this.saveDbRepoAssociations(associations);
      this.state.notifyRepoAssociationChanged();
      this.setStatus(`Unlinked database '${this.selectedDbConnection}' from repository '${this.selectedRepoFolder}'`, false);
    } else {
      associations.dbToRepo[this.selectedDbConnection] = this.selectedRepoFolder;
      this.saveDbRepoAssociations(associations);
      this.state.notifyRepoAssociationChanged();
      this.setStatus(`Linked database '${this.selectedDbConnection}' with repository '${this.selectedRepoFolder}'`, false);
    }
  }


  @HostListener('window:keydown', ['$event'])
  handleKeyboardShortcut(event: KeyboardEvent): void {
    if (event.altKey && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      this.toggleDbRepoAssociation();
    }
    if (event.altKey && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      this.toggleNewFileInput();
    }
  }

  public syncProjectAssociation(): void {
    if (this.selectedDbConnection) {
      const associatedRepo = this.resolvePrimaryRepoForDb(this.selectedDbConnection);
      if (associatedRepo && this.localRepos.some(r => r.folderName === associatedRepo)) {
        if (this.selectedRepoFolder !== associatedRepo) {
          this.selectedRepoFolder = associatedRepo;
          this.projectId = associatedRepo;
        }
      }
    }

    if (this.selectedRepoFolder) {
      this.projectId = this.selectedRepoFolder;
      this.state.setSelectedRepo(this.selectedRepoFolder);
      this.loadProjectFiles();
    } else if (this.localRepos.length > 0) {
      this.selectedRepoFolder = this.localRepos[0].folderName;
      this.projectId = this.selectedRepoFolder;
      this.state.setSelectedRepo(this.selectedRepoFolder);
      this.loadProjectFiles();
    } else {
      this.projectFiles = [];
      this.filteredFiles = [];
      this.fileTreeNodes = [];
      this.gitStatus = null;
      this.gitFileStatusMap = {};
      const paramFile = this.route.snapshot.queryParams['file'];
      if (!paramFile) {
        this.selectedFilePath = '';
        this.activeFileContent = '';
      }
      this.isLoading = false;
    }
  }

  public onDbChange(): void {
    if (!this.selectedDbConnection) return;

    const associatedRepo = this.resolvePrimaryRepoForDb(this.selectedDbConnection);

    if (associatedRepo && this.localRepos.some(r => r.folderName === associatedRepo)) {
      if (this.selectedRepoFolder !== associatedRepo) {
        this.selectedRepoFolder = associatedRepo;
        this.projectId = associatedRepo;
        this.state.setSelectedRepo(associatedRepo);
        this.setStatus(`Switched to linked repository '${associatedRepo}' for database '${this.selectedDbConnection}'`, false);
      }
    }

    const ctx = this.state.getCurrentContext();
    if (ctx.endpoint !== this.selectedDbConnection) {
      ctx.setEndpoint(this.selectedDbConnection);
      this.state.setCurrentContext(ctx);
    }

    if (this.selectedRepoFolder) {
      this.loadProjectFiles();
    }
  }

  public onRepoChange(): void {
    if (!this.selectedRepoFolder) {
      this.syncProjectAssociation();
      return;
    }

    this.projectId = this.selectedRepoFolder;
    this.state.setSelectedRepo(this.selectedRepoFolder);
    this.loadProjectFiles();
  }

  public pullRepo(rebase: boolean = false): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    const opLabel = rebase ? 'Git pull (rebase)' : 'Git pull';
    this.showAuthAction = false;
    this.setStatus(`${rebase ? 'Pulling (rebase)' : 'Pulling'} latest changes for branch '${this.currentBranch || this.branchName}'...`, false);
    this.isLoading = true;
    this.restService.pullRepository$(targetId, this.currentBranch || this.branchName, rebase).subscribe({
      next: (res) => {
        this.isLoading = false;
        if (res && res.success === false) {
          this.handleGitOperationError(opLabel, res.error || res.message || 'Pull failed');
          return;
        }
        this.setStatus(`${opLabel} completed: ${res.summary || 'up to date'}`, false);
        this.snackBar.open(`${opLabel} completed: ${res.summary || 'up to date'}`, 'Dismiss', { duration: 4000 });
        this.loadProjectFiles();
        if (this.selectedFilePath) {
          this.loadFileContent();
        }
      },
      error: (err) => {
        this.isLoading = false;
        const rawMsg = err.error?.error || err.error?.message || err.message || 'Unknown error';
        this.handleGitOperationError(opLabel, rawMsg);
      }
    });
  }

  public pruneGoneBranches(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    const remoteName = this.gitStatus?.remotes?.[0]?.name || 'origin';
    this.showAuthAction = false;
    this.isLoading = true;
    this.setStatus(`Fetching and pruning stale remote branches in '${targetId}'...`, false);

    this.restService.pruneGoneBranches$(targetId, { dryRun: true, remote: remoteName }).subscribe({
      next: (preview) => {
        this.isLoading = false;
        const gone: Array<{ name: string; upstream?: string }> = preview?.goneBranches || [];
        const skippedCurrent = preview?.skippedCurrent;

        if (gone.length === 0) {
          const msg = skippedCurrent
            ? `Fetched & pruned remote refs. Currently checked-out branch '${skippedCurrent.name}' has a gone upstream — switch to main first before pruning it.`
            : `Fetched & pruned remote refs in '${targetId}'. No gone local branches to clean up.`;
          this.setStatus(msg, false);
          this.snackBar.open(msg, 'Dismiss', { duration: 5000 });
          this.loadGitStatus();
          return;
        }

        const listText = gone.map(b => `  • ${b.name}`).join('\n');
        const skippedNote = skippedCurrent
          ? `\n\n(Note: current branch '${skippedCurrent.name}' will not be deleted while checked out.)`
          : '';
        const confirmed = confirm(
          `Delete ${gone.length} local branch${gone.length === 1 ? '' : 'es'} in '${targetId}' whose remote upstream is gone?\n\n${listText}${skippedNote}`
        );
        if (!confirmed) {
          this.setStatus('Branch cleanup cancelled (remote refs were still fetched & pruned).', false);
          return;
        }

        this.isLoading = true;
        this.setStatus(`Deleting ${gone.length} gone local branch${gone.length === 1 ? '' : 'es'}...`, false);
        this.restService.pruneGoneBranches$(targetId, {
          dryRun: false,
          branches: gone.map(b => b.name),
          remote: remoteName
        }).subscribe({
          next: (res) => {
            this.isLoading = false;
            const deleted: string[] = res?.deleted || [];
            const failed: Array<{ name: string; error: string }> = res?.failed || [];
            if (Array.isArray(res?.branches)) {
              this.availableBranches = res.branches;
            } else {
              this.loadBranches();
            }
            const summary = deleted.length > 0
              ? `Pruned ${deleted.length} branch${deleted.length === 1 ? '' : 'es'}: ${deleted.join(', ')}`
              : 'No branches were deleted.';
            const failNote = failed.length > 0
              ? ` (${failed.length} failed: ${failed.map(f => f.name).join(', ')})`
              : '';
            this.setStatus(summary + failNote, failed.length > 0);
            this.snackBar.open(summary + failNote, 'Dismiss', { duration: 5000 });
            this.loadGitStatus();
            this.cdRef.detectChanges();
          },
          error: (err) => {
            this.isLoading = false;
            const rawMsg = err.error?.error || err.error?.message || err.message || 'Failed to delete branches';
            this.handleGitOperationError('Prune branches', rawMsg);
          }
        });
      },
      error: (err) => {
        this.isLoading = false;
        const rawMsg = err.error?.error || err.error?.message || err.message || 'Failed to fetch & prune';
        this.handleGitOperationError('Prune branches', rawMsg);
      }
    });
  }

  public cloneNewRepo(): void {
    if (!this.cloneRemoteUrl || !this.cloneFolderName) {
      this.setStatus('Please enter both Git Remote URL and Folder Name', true);
      return;
    }

    this.showAuthAction = false;
    this.setStatus(`Cloning ${this.cloneRemoteUrl} into ${this.baseReposDir}/${this.cloneFolderName}...`, false);
    this.restService.cloneRepository$(this.cloneRemoteUrl, this.cloneFolderName).subscribe({
      next: (res) => {
        if (res.success) {
          this.setStatus(res.message || `Cloned ${this.cloneFolderName} successfully`, false);
          this.snackBar.open(res.message || `Cloned ${this.cloneFolderName} successfully`, 'Dismiss', { duration: 4000 });
          this.showCloneForm = false;
          this.selectedRepoFolder = res.folderName;
          this.cloneRemoteUrl = '';
          this.cloneFolderName = '';
          this.loadLocalRepos();
        } else {
          this.handleGitOperationError('Clone', res.message || 'Clone failed');
        }
      },
      error: (err) => {
        const rawMsg = err.error?.error || err.error?.message || err.message || 'Unknown error';
        this.handleGitOperationError('Clone', rawMsg);
      }
    });
  }

  public loadProjectFiles(): void {
    if (!this.selectedRepoFolder) {
      this.isLoading = false;
      this.projectFiles = [];
      this.filteredFiles = [];
      this.fileTreeNodes = [];
      this.selectedFilePath = '';
      this.activeFileContent = '';
      return;
    }
    const targetId = this.selectedRepoFolder;
    this.syncWorkspacesFromLocalRepos();
    const ws = this.workspaceMap[targetId];
    if (ws) {
      ws.expanded = true;
      ws.loading = true;
    }

    this.restService.listGitFiles$(targetId).subscribe({
      next: (res) => {
        this.projectFiles = res.files || [];
        const paramFile = this.route.snapshot.queryParams['file'];
        if (paramFile && this.projectFiles.includes(paramFile)) {
          this.selectedFilePath = paramFile;
        } else if (this.selectedFilePath && !this.projectFiles.includes(this.selectedFilePath)) {
          // Selected file does not belong to this repository — do not auto-open .gitignore or files[0]
          if (!this.activeTab || this.activeTab.repo === targetId) {
            this.selectedFilePath = '';
          }
        }

        if (ws) {
          ws.files = [...this.projectFiles];
          ws.loaded = true;
          ws.loading = false;
          ws.dbMapData = this.dbMapData;
          ws.gitFileStatusMap = { ...this.gitFileStatusMap };
          this.applyFileFilterForWorkspace(ws);
          this.filteredFiles = [...ws.filteredFiles];
          this.fileTreeNodes = ws.treeNodes;
        } else {
          this.applyFileFilterForActiveOnly();
        }

        this.loadDbMapData();
        this.loadBranches();
        this.loadGitStatus();
        if (this.selectedFilePath && this.projectFiles.includes(this.selectedFilePath)) {
          this.openFile(this.selectedFilePath);
        } else {
          this.isLoading = false;
        }
        this.cdRef.detectChanges();
      },
      error: (err) => {
        if (ws) {
          ws.loading = false;
        }
        this.setStatus(`Error loading files for repository '${targetId}': ${err.message}`, true);
        this.isLoading = false;
      }
    });
  }

  public loadGitStatus(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId || typeof this.restService.getGitStatus$ !== 'function') {
      this.gitStatus = null;
      this.gitFileStatusMap = {};
      return;
    }

    this.restService.getGitStatus$(targetId).subscribe({
      next: (status) => {
        this.gitStatus = status;
        const map: Record<string, string> = {};
        if (status && Array.isArray(status.files)) {
          for (const f of status.files) {
            map[f.path] = f.status === '?' ? 'U' : f.status;
          }
        }
        const prevKeys = Object.keys(this.gitFileStatusMap);
        const nextKeys = Object.keys(map);
        const statusMapChanged =
          prevKeys.length !== nextKeys.length ||
          nextKeys.some(k => this.gitFileStatusMap[k] !== map[k]);
        this.gitFileStatusMap = map;
        const activeWs = this.selectedRepoFolder ? this.workspaceMap[this.selectedRepoFolder] : null;
        if (activeWs) {
          activeWs.gitStatus = status;
          activeWs.gitFileStatusMap = { ...map };
          activeWs.hasRemote = !!status?.hasRemote;
        }
        if (statusMapChanged) {
          this.rebuildFileTree();
        } else {
          try {
            this.cdRef.detectChanges();
          } catch (_) { }
        }
      },
      error: () => {
        this.gitStatus = null;
        this.gitFileStatusMap = {};
      }
    });
  }

  public loadBranches(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    this.restService.getGitBranches$(targetId).subscribe({
      next: (res) => {
        this.currentBranch = res.currentBranch || 'main';
        this.availableBranches = res.branches || [this.currentBranch];
        // Default the commit modal branchName to currentBranch
        this.branchName = this.currentBranch;
      },
      error: (err) => {
        logger: console.warn('Could not load branches:', err.message);
      }
    });
  }

  public onBranchChange(newBranch: string): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId || !newBranch || newBranch === this.currentBranch) return;

    this.setStatus(`Switching to branch '${newBranch}'...`, false);
    this.restService.switchGitBranch$(targetId, newBranch).subscribe({
      next: () => {
        this.currentBranch = newBranch;
        this.branchName = newBranch;
        this.invalidateRepoTabsAfterBranchChange(targetId);
        this.setStatus(`Switched to branch '${newBranch}'`, false);
        this.loadBranches();
        this.loadProjectFiles();
      },
      error: (err) => {
        this.setStatus(`Failed to switch branch: ${err.message}`, true);
      }
    });
  }

  public getDefaultBaseBranch(): string {
    const branches = this.availableBranches || [];
    if (branches.includes('main')) return 'main';
    if (branches.includes('master')) return 'master';
    return this.currentBranch || branches[0] || '';
  }

  public get newBranchPreviewCommands(): string[] {
    const base = (this.newBranchBase || this.currentBranch || 'main').trim();
    const target = (this.newBranchName || '').trim() || '<new-branch>';
    const cmds: string[] = [];
    if (base && base !== this.currentBranch) {
      cmds.push(`git checkout ${base}`);
    }
    if (this.newBranchPullRebase && this.hasConfiguredRemote && base) {
      cmds.push(`git pull --rebase ${this.activeRemoteName} ${base}`);
    }
    cmds.push(`git checkout -b ${target}`);
    return cmds;
  }

  public openNewBranchDialog(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) {
      this.snackBar.open('Please select a repository first.', 'Dismiss', { duration: 3500 });
      return;
    }

    this.newBranchName = '';
    this.newBranchBase = this.getDefaultBaseBranch();
    this.newBranchPullRebase = this.hasConfiguredRemote;

    // Ensure branch list is populated if the repo was just activated
    if ((!this.availableBranches || this.availableBranches.length === 0) && typeof this.restService.getGitBranches$ === 'function') {
      this.restService.getGitBranches$(targetId).subscribe({
        next: (res) => {
          this.currentBranch = res.currentBranch || this.currentBranch;
          this.availableBranches = res.branches || [];
          if (!this.newBranchBase) {
            this.newBranchBase = this.getDefaultBaseBranch();
          }
          this.cdRef.detectChanges();
        },
        error: () => { }
      });
    }

    if (this.newBranchDialog && this.dialog) {
      const ref = this.dialog.open(this.newBranchDialog, {
        width: '500px',
        maxWidth: '95vw'
      });
      this.activeNewBranchDialogRef = ref;
      ref.afterClosed().subscribe((confirmed: boolean) => {
        this.activeNewBranchDialogRef = null;
        if (confirmed) {
          this.createNewBranch();
        }
      });
    } else {
      this.showNewBranchInput = true;
      this.cdRef.detectChanges();
    }
  }

  public submitNewBranchDialog(): void {
    if (!this.newBranchName.trim() || this.isLoading) return;
    if (this.activeNewBranchDialogRef) {
      this.activeNewBranchDialogRef.close(true);
    } else {
      this.createNewBranch();
    }
  }

  public openNewBranchBar(toggle: boolean = false): void {
    if (toggle && this.showNewBranchInput) {
      this.showNewBranchInput = false;
      this.cdRef.detectChanges();
      return;
    }
    this.openNewBranchDialog();
  }

  public createNewBranch(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId || !this.newBranchName.trim()) return;

    const branch = this.newBranchName.trim();
    const baseBranch = (this.newBranchBase || '').trim() || undefined;
    const pullRebase = Boolean(this.newBranchPullRebase && this.hasConfiguredRemote);
    const stepSummary = [
      baseBranch && baseBranch !== this.currentBranch ? `checkout ${baseBranch}` : null,
      pullRebase ? `pull --rebase` : null,
      `checkout -b ${branch}`
    ].filter(Boolean).join(' → ');

    this.isLoading = true;
    this.setStatus(`Running ${stepSummary}...`, false);
    const options = (baseBranch || pullRebase)
      ? { baseBranch, pullRebase, ...(pullRebase ? { remote: this.activeRemoteName } : {}) }
      : undefined;
    const req$ = options
      ? this.restService.switchGitBranch$(targetId, branch, true, options)
      : this.restService.switchGitBranch$(targetId, branch, true);

    req$.subscribe({
      next: (res) => {
        this.isLoading = false;
        this.currentBranch = branch;
        this.branchName = branch;
        this.newBranchName = '';
        this.showNewBranchInput = false;
        this.invalidateRepoTabsAfterBranchChange(targetId);
        const fromNote = res?.baseBranch
          ? (res?.pulled ? ` from updated '${res.baseBranch}'` : ` from '${res.baseBranch}'`)
          : '';
        const msg = `Created and checked out branch '${branch}'${fromNote}`;
        this.setStatus(msg, false);
        this.snackBar.open(msg, 'Dismiss', { duration: 4000 });
        this.loadBranches();
        this.loadGitStatus();
        this.loadProjectFiles();
        this.cdRef.detectChanges();
      },
      error: (err) => {
        this.isLoading = false;
        const rawMsg = err?.error?.error || err?.message || 'Unknown error';
        this.handleGitOperationError('Create Branch', rawMsg);
        this.cdRef.detectChanges();
      }
    });
  }

  public toggleNewFileInput(): void {
    if (!this.selectedRepoFolder) {
      this.setStatus('Please select a repository first', true);
      return;
    }
    this.showNewFileInput = !this.showNewFileInput;
    if (this.showNewFileInput) {
      setTimeout(() => {
        this.newFileInputRef?.nativeElement?.focus();
      }, 50);
    }
  }

  public cancelNewFile(): void {
    this.showNewFileInput = false;
    this.newFilePath = '';
  }

  public createNewFile(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) {
      this.setStatus('Please select a repository first', true);
      return;
    }

    let filePath = (this.newFilePath || '').trim();
    if (!filePath) {
      this.setStatus('Please enter a valid file path', true);
      return;
    }

    // Normalize path separators and remove leading slashes
    filePath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');

    if (filePath.includes('..')) {
      this.setStatus("File path cannot contain '..'", true);
      return;
    }

    // If file already exists in project, simply open it
    if (this.projectFiles.includes(filePath)) {
      this.setStatus(`File '${filePath}' already exists. Opening existing file.`, false);
      this.cancelNewFile();
      this.openFile(filePath);
      return;
    }

    this.setStatus(`Creating file '${filePath}'...`, false);
    this.isLoading = true;

    this.restService.saveGitFile$(targetId, filePath, '').subscribe({
      next: () => {
        this.setStatus(`Successfully created '${filePath}'`, false);
        this.cancelNewFile();
        this.restService.listGitFiles$(targetId).subscribe({
          next: (res) => {
            this.isLoading = false;
            this.projectFiles = res.files || [];
            this.applyFileFilter();
            this.openFile(filePath);
            setTimeout(() => {
              this.monacoEditor?.focus();
            }, 200);
          },
          error: (err) => {
            this.isLoading = false;
            this.setStatus(`File created, but failed to reload file list: ${err.message}`, true);
          }
        });
      },
      error: (err) => {
        this.isLoading = false;
        this.setStatus(`Failed to create file '${filePath}': ${err.message}`, true);
      }
    });
  }

  public confirmDeleteFile(filePath: string, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    if (!filePath) return;
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) {
      this.setStatus('Please select a repository first', true);
      return;
    }

    if (this.confirmDeleteDialog) {
      const dialogRef = this.dialog.open(this.confirmDeleteDialog, {
        data: { filePath },
        width: '420px'
      });

      dialogRef.afterClosed().subscribe(confirmed => {
        if (confirmed) {
          this.executeDeleteFile(filePath);
        }
      });
    } else {
      if (confirm(`Are you sure you want to delete '${filePath}' from repository '${targetId}'?`)) {
        this.executeDeleteFile(filePath);
      }
    }
  }

  public executeDeleteFile(filePath: string): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    this.setStatus(`Deleting '${filePath}'...`, false);
    this.isLoading = true;

    this.restService.deleteGitFile$(targetId, filePath).subscribe({
      next: () => {
        this.isLoading = false;
        this.setStatus(`Deleted '${filePath}' successfully`, false);

        const deletedKey = this.makeTabKey(targetId, filePath);
        const deletedTab = this.openTabs.find(t => t.key === deletedKey);
        if (deletedTab) {
          deletedTab.isDirty = false;
          this.closeTab(deletedTab);
          this.setStatus(`Deleted '${filePath}' successfully`, false);
        } else if (this.selectedFilePath === filePath) {
          this.clearOpenEditorState();
        }

        this.loadProjectFiles();
      },
      error: (err) => {
        this.isLoading = false;
        this.setStatus(`Failed to delete '${filePath}': ${err.error?.error || err.message}`, true);
      }
    });
  }

  public downloadFile(filePath: string, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId || !filePath) return;

    this.setStatus(`Downloading '${filePath}'...`, false);
    this.restService.downloadGitFile$(targetId, filePath).subscribe({
      next: (blob: Blob) => {
        const filename = filePath.split('/').pop() || filePath;
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.URL.revokeObjectURL(url);
        this.setStatus(`Downloaded '${filename}' successfully`, false);
      },
      error: (err) => {
        this.setStatus(`Failed to download '${filePath}': ${err.error?.error || err.message}`, true);
      }
    });
  }

  private applyFileFilterForActiveOnly(): void {
    if (!this.fileFilterQuery) {
      this.filteredFiles = [...this.projectFiles];
    } else {
      const q = this.fileFilterQuery.toLowerCase();
      this.filteredFiles = this.projectFiles.filter(f => {
        if (f.toLowerCase().includes(q)) return true;
        if (this.dbMapData && this.dbMapData.files && this.dbMapData.files[f]) {
          return this.dbMapData.files[f].some((obj: string) => obj.toLowerCase().includes(q));
        }
        return false;
      });
    }
    this.rebuildFileTree();
  }

  public applyFileFilter(): void {
    const activeRepo = this.selectedRepoFolder;
    for (const ws of Object.values(this.workspaceMap)) {
      if (ws.loaded) {
        this.applyFileFilterForWorkspace(ws);
      }
    }
    const activeWs = activeRepo ? this.workspaceMap[activeRepo] : null;
    if (activeWs && activeWs.loaded) {
      this.filteredFiles = [...activeWs.filteredFiles];
      this.fileTreeNodes = activeWs.treeNodes;
      try {
        this.cdRef.detectChanges();
      } catch (_) { }
      return;
    }
    this.applyFileFilterForActiveOnly();
  }

  public rebuildFileTree(): void {
    this.fileTreeNodes = this.buildFileTree(this.filteredFiles);
    if (this.selectedFilePath) {
      this.expandPathToNode(this.selectedFilePath);
    }
    const activeWs = this.selectedRepoFolder ? this.workspaceMap[this.selectedRepoFolder] : null;
    if (activeWs) {
      activeWs.dbMapData = this.dbMapData;
      activeWs.gitFileStatusMap = { ...this.gitFileStatusMap };
      activeWs.treeNodes = this.fileTreeNodes;
    }
    try {
      this.cdRef.detectChanges();
    } catch (e) { }
  }

  public expandPathToNode(filePath: string): void {
    this.expandPathInNodes(this.fileTreeNodes, filePath);
  }

  private expandPathInNodes(nodes: FileTreeNode[], filePath: string): void {
    if (!filePath || !nodes) return;
    const parts = filePath.split('/');
    let currentLevel = nodes;

    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      const found = currentLevel.find(node => node.name === part && node.type === 'folder');
      if (found) {
        found.expanded = true;
        if (found.children) {
          currentLevel = found.children;
        }
      }
    }
  }

  private buildFileTree(filePaths: string[]): FileTreeNode[] {
    return this.buildFileTreeForData(filePaths, this.dbMapData, this.gitFileStatusMap);
  }

  private buildFileTreeForData(
    filePaths: string[],
    dbMapData: any,
    gitFileStatusMap: Record<string, string>
  ): FileTreeNode[] {
    const root: FileTreeNode[] = [];
    const rootMap = new Map<string, FileTreeNode>();
    const childMaps = new WeakMap<FileTreeNode, Map<string, FileTreeNode>>();
    const isFiltering = !!this.fileFilterQuery;
    const dbFiles = dbMapData?.files;

    for (const filePath of filePaths) {
      const parts = filePath.split('/');
      let currentLevel = root;
      let currentMap = rootMap;
      let currentPath = '';

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const isFile = (i === parts.length - 1);
        currentPath = currentPath ? `${currentPath}/${part}` : part;

        let existingNode = currentMap.get(part);

        if (!existingNode) {
          const badges = isFile && dbFiles?.[currentPath] ? dbFiles[currentPath] : undefined;
          const displayBadges = badges && badges.length > 0 ? badges.slice(0, 2) : undefined;
          const extraCount = badges && badges.length > 2 ? badges.length - 2 : 0;
          existingNode = {
            name: part,
            path: currentPath,
            type: isFile ? 'file' : 'folder',
            expanded: isFiltering,
            children: isFile ? undefined : [],
            dbBadges: displayBadges,
            extraBadgeCount: extraCount,
            gitStatus: isFile ? gitFileStatusMap[currentPath] : undefined
          };
          currentLevel.push(existingNode);
          currentMap.set(part, existingNode);
          if (!isFile) {
            childMaps.set(existingNode, new Map<string, FileTreeNode>());
          }
        }

        if (!isFile) {
          currentLevel = existingNode.children!;
          let nextMap = childMaps.get(existingNode);
          if (!nextMap) {
            nextMap = new Map<string, FileTreeNode>();
            childMaps.set(existingNode, nextMap);
          }
          currentMap = nextMap;
        }
      }
    }

    const sortNodes = (nodes: FileTreeNode[]) => {
      nodes.sort((a, b) => {
        if (a.type !== b.type) {
          return a.type === 'folder' ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });
      for (const node of nodes) {
        if (node.children) sortNodes(node.children);
      }
    };

    sortNodes(root);
    return root;
  }

  public loadDbMapData(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) {
      if (this.dbMapData !== null) {
        this.dbMapData = null;
        this.rebuildFileTree();
      }
      return;
    }

    if (typeof this.restService.getProjectCodeMap$ === 'function') {
      this.restService.getProjectCodeMap$(targetId, this.selectedDbConnection || undefined).subscribe({
        next: (mapData) => {
          const nextMap = mapData || null;
          const hadMap = this.dbMapData !== null;
          this.dbMapData = nextMap;
          this.updateCurrentFileDbObjects();
          if (hadMap || (nextMap && nextMap.files && Object.keys(nextMap.files).length > 0)) {
            this.rebuildFileTree();
          }
        },
        error: () => {
          const hadMap = this.dbMapData !== null;
          this.dbMapData = null;
          this.updateCurrentFileDbObjects();
          if (hadMap) {
            this.rebuildFileTree();
          }
        }
      });
      return;
    }

    const loadRootMap = () => {
      this.restService.getGitFile$(targetId, 'visulate/oracle-code-map.json').subscribe({
        next: (res) => {
          try {
            this.dbMapData = JSON.parse(res.content);
            this.updateCurrentFileDbObjects();
            this.rebuildFileTree();
          } catch (e) {
            this.dbMapData = null;
            this.rebuildFileTree();
          }
        },
        error: () => {
          this.dbMapData = null;
          this.rebuildFileTree();
        }
      });
    };

    if (this.selectedDbConnection) {
      const db = this.selectedDbConnection.toLowerCase().trim();
      const visulateDbPath = `visulate/${db}/oracle-code-map.json`;

      this.restService.getGitFile$(targetId, visulateDbPath).subscribe({
        next: (res) => {
          try {
            this.dbMapData = JSON.parse(res.content);
            this.updateCurrentFileDbObjects();
            this.rebuildFileTree();
          } catch (e) {
            loadRootMap();
          }
        },
        error: () => {
          loadRootMap();
        }
      });
    } else {
      loadRootMap();
    }
  }

  public openFile(
    filePath: string,
    options?: { mdMode?: 'edit' | 'split' | 'preview'; forceReload?: boolean }
  ): void {
    if (!filePath) return;
    this.snapshotActiveTabBuffer();

    const targetRepo = this.selectedRepoFolder || this.projectId || '';
    const tab = this.ensureTabEntry(targetRepo, filePath, options?.mdMode);
    this.activeTabKey = tab.key;
    this.selectedFolderPath = '';
    this.selectedFilePath = filePath;

    if (this.viewMode === 'migration') {
      this.viewMode = 'editor';
      this.activeCompare = null;
      this.activeAiDiff = null;
      this.cdRef.detectChanges();
      setTimeout(() => {
        if (this.isDestroyed) return;
        this.initMonaco();
        if (this.monacoEditor) this.monacoEditor.layout();
      }, 0);
    }

    if (tab.isMarkdown) {
      this.mdViewMode = options?.mdMode || tab.mdViewMode || 'edit';
      tab.mdViewMode = this.mdViewMode;
    } else {
      this.mdViewMode = 'edit';
    }

    this.state.setLastSelectedFile(filePath, targetRepo);
    this.updateCurrentFileDbObjects();

    if (this.viewMode === 'editor' && tab.loaded && !options?.forceReload) {
      this.activeFileContent = tab.content;
      this.setMarkdownPreview(tab.content);
      try {
        this.updateSingleEditorModel();
      } catch (e) {
        console.error('Error setting editor model:', e);
      }
      this.setStatus(`Switched to ${filePath}`, false);
      this.cdRef.detectChanges();
    } else {
      this.loadFileContent();
    }

    const url = this.router.url || '';
    if (!url.includes('/workbench')) {
      return;
    }

    const currentParams = this.route.snapshot.queryParams;
    const shouldClearMode = currentParams['mode'] === 'migration';
    if (currentParams['file'] !== filePath || currentParams['projectId'] !== targetRepo || currentParams['db'] !== this.selectedDbConnection || shouldClearMode) {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {
          db: this.selectedDbConnection,
          file: filePath,
          projectId: targetRepo,
          ...(shouldClearMode ? { mode: null } : {})
        },
        queryParamsHandling: 'merge',
        replaceUrl: true
      });
    }
  }

  public updateCurrentFileDbObjects(): void {
    if (this.dbMapData && this.dbMapData.files && this.selectedFilePath) {
      this.currentFileDbObjects = this.dbMapData.files[this.selectedFilePath] || [];
    } else {
      this.currentFileDbObjects = [];
    }
  }

  public getFileDbBadge(filePath: string): string[] {
    if (this.dbMapData && this.dbMapData.files && this.dbMapData.files[filePath]) {
      return this.dbMapData.files[filePath];
    }
    return [];
  }

  public loadFileContent(): void {
    if (!this.selectedFilePath) return;
    const targetId = this.selectedRepoFolder || this.projectId;
    this.isLoading = true;
    this.setStatus(`Loading ${this.selectedFilePath}...`, false);

    const requestedPath = this.selectedFilePath;
    if (this.viewMode === 'editor') {
      this.restService.getGitFile$(targetId, requestedPath).subscribe({
        next: (res) => {
          const loadedContent = res.content || '';
          const tab = this.openTabs.find(t => t.key === this.makeTabKey(targetId, requestedPath));
          if (tab) {
            tab.content = loadedContent;
            tab.savedContent = loadedContent;
            tab.isDirty = false;
            tab.loaded = true;
          }
          if (this.activeTabKey === this.makeTabKey(targetId, requestedPath) && this.viewMode === 'editor') {
            this.activeFileContent = loadedContent;
            this.setMarkdownPreview(this.activeFileContent);
            try {
              this.updateSingleEditorModel();
            } catch (e) {
              console.error('Error setting editor model:', e);
            }
          }
          this.isLoading = false;
          this.setStatus(`Loaded ${requestedPath}`, false);
          this.cdRef.detectChanges();
        },
        error: (err) => {
          this.setStatus(`Error loading file: ${err.message}`, true);
          this.isLoading = false;
        }
      });
    } else if (this.activeAiDiff) {
      this.originalContent = this.activeAiDiff.before || '';
      this.modifiedContent = this.activeAiDiff.after || '';
      try {
        this.updateDiffEditorModels();
      } catch (e) {
        console.error('Error setting AI diff models:', e);
      }
      this.isLoading = false;
      this.setStatus(`Loaded AI diff for ${requestedPath}`, false);
    } else {
      // Diff mode
      this.restService.getGitFile$(targetId, this.selectedFilePath, 'HEAD').subscribe({
        next: (origRes) => {
          this.originalContent = origRes.content || '';
          this.restService.getGitFile$(targetId, this.selectedFilePath).subscribe({
            next: (modRes) => {
              this.modifiedContent = modRes.content || '';
              try {
                this.updateDiffEditorModels();
              } catch (e) {
                console.error('Error setting diff models:', e);
              }
              this.isLoading = false;
              this.setStatus(`Loaded diff for ${this.selectedFilePath}`, false);
            },
            error: () => {
              this.modifiedContent = this.originalContent;
              try {
                this.updateDiffEditorModels();
              } catch (e) {
                console.error('Error setting diff models:', e);
              }
              this.isLoading = false;
            }
          });
        },
        error: () => {
          this.restService.getGitFile$(targetId, this.selectedFilePath).subscribe({
            next: (modRes) => {
              this.originalContent = '';
              this.modifiedContent = modRes.content || '';
              try {
                this.updateDiffEditorModels();
              } catch (e) {
                console.error('Error setting diff models:', e);
              }
              this.isLoading = false;
            },
            error: () => {
              this.isLoading = false;
            }
          });
        }
      });
    }
  }

  public toggleViewMode(mode: 'editor' | 'diff' | 'migration'): void {
    if (this.viewMode === mode && !this.activeCompare && !this.activeAiDiff) return;
    this.snapshotActiveTabBuffer();
    if (mode === 'editor') {
      this.activeCompare = null;
      this.activeAiDiff = null;
    } else if (mode === 'diff') {
      this.activeAiDiff = null;
    }
    this.viewMode = mode;
    const url = this.router.url || '';
    if (url.includes('/workbench') && mode !== 'migration' && this.route.snapshot.queryParams['mode'] === 'migration') {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { mode: null },
        queryParamsHandling: 'merge',
        replaceUrl: true
      });
    }
    if (mode === 'migration') {
      this.cdRef.detectChanges();
      return;
    }
    this.cdRef.detectChanges();
    setTimeout(() => {
      if (this.isDestroyed) return;
      if (mode === 'editor' && this.activeTab?.isDirty) {
        this.activeFileContent = this.activeTab.content;
        this.setMarkdownPreview(this.activeFileContent);
        this.initMonaco();
        this.updateSingleEditorModel();
      } else {
        this.initMonaco();
        if (this.selectedFilePath) {
          this.loadFileContent();
        }
      }
      if (this.monacoEditor) {
        this.monacoEditor.layout();
      } else if (this.diffEditor) {
        this.diffEditor.layout();
      }
    }, 0);
  }

  public setViewMode(mode: 'editor' | 'diff' | 'migration'): void {
    this.toggleViewMode(mode);
  }

  public onModernizationOpenDocument(event: { repo: string; path: string; mdMode?: 'edit' | 'preview' }): void {
    if (!event?.repo || !event?.path) return;
    const desiredMdMode: 'edit' | 'preview' = event.path.toLowerCase().endsWith('.md')
      ? (event.mdMode || 'preview')
      : 'edit';
    this.openFileInWorkspace(event.repo, event.path, 'editor', desiredMdMode);
  }

  public onModernizationBranchChanged(event: { repo: string; branch: string }): void {
    if (!event?.repo) return;
    this.invalidateRepoTabsAfterBranchChange(event.repo);
    this.setStatus(`Switched '${event.repo}' to branch '${event.branch}'.`, false);
    this.loadWorkspaceFiles(event.repo, this.selectedRepoFolder === event.repo);
    this.loadGitStatusForWorkspace(event.repo);
    if (this.selectedRepoFolder === event.repo) {
      this.currentBranch = event.branch;
      this.loadBranches();
      this.loadGitStatus();
      if (this.selectedFilePath && this.activeTab && !this.activeTab.isDirty && this.viewMode === 'editor') {
        this.loadFileContent();
      }
    }
  }

  public onModernizationProjectChanged(event: { repo: string; slug: string }): void {
    if (!event?.repo) return;
    this.loadWorkspaceFiles(event.repo, this.selectedRepoFolder === event.repo);
    this.loadGitStatusForWorkspace(event.repo);
    if (this.selectedRepoFolder === event.repo) {
      this.loadGitStatus();
    }
  }

  public onModernizationAskAgent(prompt: string): void {
    if (!prompt) return;
    this.showRightPanel('ai');
    if (this.chatComponent) {
      this.chatComponent.sendMessage(prompt);
    } else {
      this.state.addMessage({ user: 'You', text: prompt });
    }
  }

  private initMonaco(): void {
    if (typeof monaco !== 'undefined') {
      this.setupMonacoEditor();
    } else {
      this.loadMonacoScript(() => this.setupMonacoEditor());
    }
  }

  private loadMonacoScript(callback: () => void): void {
    const windowObj = window as any;
    const runIfAlive = () => {
      if (this.isDestroyed) return;
      this.monacoLoaded = true;
      callback();
    };

    if (windowObj.monaco && windowObj.monaco.editor) {
      runIfAlive();
      return;
    }

    // Deduplicate concurrent loads so Monaco's AMD loader & editor.main are NEVER injected twice
    // (double-loading registers duplicate global keybindings, causing Backspace to delete 2 chars).
    if (!windowObj.__visulateMonacoLoadPromise) {
      windowObj.__visulateMonacoLoadPromise = new Promise<void>((resolve, reject) => {
        const loadEditorMain = () => {
          try {
            windowObj.require.config({ paths: { vs: 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.45.0/min/vs' } });
            windowObj.require(['vs/editor/editor.main'], () => {
              resolve();
            }, (err: any) => {
              reject(err);
            });
          } catch (e) {
            reject(e);
          }
        };

        if (windowObj.require && windowObj.require.config) {
          loadEditorMain();
          return;
        }

        const existingScript = document.querySelector('script[data-visulate-monaco-loader="true"]') as HTMLScriptElement | null;
        if (existingScript) {
          existingScript.addEventListener('load', loadEditorMain, { once: true });
          existingScript.addEventListener('error', (err) => reject(err), { once: true });
          return;
        }

        const loaderScript = document.createElement('script');
        loaderScript.type = 'text/javascript';
        loaderScript.setAttribute('data-visulate-monaco-loader', 'true');
        loaderScript.src = 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.45.0/min/vs/loader.js';
        loaderScript.onload = loadEditorMain;
        loaderScript.onerror = (err) => reject(err);
        document.body.appendChild(loaderScript);
      }).catch((err: any) => {
        windowObj.__visulateMonacoLoadPromise = null;
        throw err;
      });
    }

    windowObj.__visulateMonacoLoadPromise.then(
      () => runIfAlive(),
      (err: any) => {
        console.warn('Monaco CDN script failed to load:', err);
        if (!this.isDestroyed) {
          this.monacoLoaded = false;
          this.isLoading = false;
        }
      }
    );
  }

  private detectLanguage(filename: string): string {
    if (!filename) return 'plaintext';
    if (filename.endsWith('.sql') || filename.endsWith('.pks') || filename.endsWith('.pkb') || filename.endsWith('.pls')) {
      return 'sql';
    }
    if (filename.endsWith('.php')) return 'php';
    if (filename.endsWith('.ts') || filename.endsWith('.tsx')) return 'typescript';
    if (filename.endsWith('.js') || filename.endsWith('.jsx')) return 'javascript';
    if (filename.endsWith('.md')) return 'markdown';
    if (filename.endsWith('.json')) return 'json';
    if (filename.endsWith('.py')) return 'python';
    if (filename.endsWith('.java')) return 'java';
    if (filename.endsWith('.html') || filename.endsWith('.htm')) return 'html';
    if (filename.endsWith('.css') || filename.endsWith('.scss')) return 'css';
    return 'plaintext';
  }

  private registerCustomThemes(): void {
    if (typeof monaco === 'undefined' || !monaco.editor) return;

    try {
      monaco.editor.defineTheme('visulate-light', {
        base: 'vs',
        inherit: true,
        rules: [],
        colors: {
          'editor.background': '#fdf6e3',
          'editorGutter.background': '#eee8d5',
          'minimap.background': '#fdf6e3',
          'diffEditor.insertedTextBackground': 'rgba(108, 153, 0, 0.15)',
          'diffEditor.removedTextBackground': 'rgba(220, 50, 47, 0.15)'
        }
      });

      monaco.editor.defineTheme('visulate-dark', {
        base: 'vs-dark',
        inherit: true,
        rules: [],
        colors: {
          'editor.background': '#121212',
          'editorGutter.background': '#1e1e1e',
          'minimap.background': '#121212'
        }
      });
    } catch (e) {
      console.warn('Could not define custom monaco themes:', e);
    }
  }

  private updateMonacoTheme(): void {
    if (typeof monaco !== 'undefined' && monaco && monaco.editor) {
      this.registerCustomThemes();
      monaco.editor.setTheme(this.isDarkMode ? 'visulate-dark' : 'visulate-light');
    }
  }

  private setupMonacoEditor(): void {
    if (this.isDestroyed || !this.editorContainer || !this.editorContainer.nativeElement) return;
    const containerEl = this.editorContainer.nativeElement;

    this.registerCustomThemes();

    if (this.viewMode === 'editor' && this.monacoEditor) {
      const domNode = typeof this.monacoEditor.getDomNode === 'function' ? this.monacoEditor.getDomNode() : null;
      if (domNode && containerEl.contains(domNode)) {
        this.updateSingleEditorModel();
        this.updateMonacoTheme();
        this.monacoEditor.layout();
        return;
      }
    }
    if (this.viewMode === 'diff' && this.diffEditor) {
      const domNode = typeof this.diffEditor.getDomNode === 'function' ? this.diffEditor.getDomNode() : null;
      if (domNode && containerEl.contains(domNode)) {
        this.updateDiffEditorModels();
        this.updateMonacoTheme();
        this.diffEditor.layout();
        return;
      }
    }

    this.disposeEditors();

    // Always mount each new Monaco editor/diffEditor on a brand-new child host element.
    // Workaround for microsoft/monaco-editor#4370: disposing a DiffEditor leaves stale DOM
    // keydown listeners attached to its parent node, causing Backspace to delete 2 characters
    // if a subsequent editor is created directly on the same container element.
    const hostEl = document.createElement('div');
    hostEl.className = 'monaco-editor-host';
    hostEl.style.width = '100%';
    hostEl.style.height = '100%';
    hostEl.setAttribute('data-monaco-mode', this.viewMode);
    containerEl.appendChild(hostEl);
    this.editorHostEl = hostEl;

    const currentTheme = this.isDarkMode ? 'visulate-dark' : 'visulate-light';

    if (this.viewMode === 'editor') {
      this.monacoEditor = monaco.editor.create(hostEl, {
        theme: currentTheme,
        automaticLayout: true,
        wordWrap: this.isWordWrap ? 'on' : 'off',
        minimap: { enabled: true },
        scrollBeyondLastLine: false,
        editContext: false
      });

      this.monacoEditor.onDidChangeModelContent(() => {
        if (this.isUpdatingModelProgrammatically) return;
        const val = this.monacoEditor.getValue();
        const tab = this.activeTab;
        let needsCd = false;
        if (tab) {
          const prevDirty = tab.isDirty;
          tab.content = val;
          if (tab.loaded) {
            tab.isDirty = tab.content !== tab.savedContent;
          }
          if (tab.isDirty !== prevDirty) {
            needsCd = true;
          }
        }
        if (this.isMarkdownFile && this.mdViewMode !== 'edit') {
          this.setMarkdownPreview(val);
          needsCd = true;
        }
        if (needsCd) {
          this.cdRef.detectChanges();
        }
      });

      this.updateSingleEditorModel();

      this.monacoEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        this.saveDraft();
      });
    } else {
      this.diffEditor = monaco.editor.createDiffEditor(hostEl, {
        theme: currentTheme,
        automaticLayout: true,
        wordWrap: this.isWordWrap ? 'on' : 'off',
        originalEditable: false,
        readOnly: false,
        editContext: false
      });

      this.updateDiffEditorModels();

      const modifiedEditor = this.diffEditor.getModifiedEditor();
      modifiedEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        this.saveDraft();
      });
    }

    this.monacoLoaded = true;
    setTimeout(() => {
      if (this.monacoEditor) this.monacoEditor.layout();
      if (this.diffEditor) this.diffEditor.layout();
    }, 100);
  }

  private updateSingleEditorModel(): void {
    if (typeof monaco === 'undefined') {
      this.initMonaco();
      return;
    }

    if (!this.monacoEditor && this.viewMode === 'editor') {
      this.setupMonacoEditor();
      return;
    }

    if (!this.monacoEditor) return;

    const lang = this.detectLanguage(this.selectedFilePath);
    const uri = this.buildTabMonacoUri(this.selectedRepoFolder || this.projectId || 'default', this.selectedFilePath || 'untitled');

    this.isUpdatingModelProgrammatically = true;
    try {
      let model = monaco.editor.getModel(uri);
      if (!model) {
        model = monaco.editor.createModel(this.activeFileContent || '', lang, uri);
      } else {
        if (model.getValue() !== (this.activeFileContent || '')) {
          model.setValue(this.activeFileContent || '');
        }
        monaco.editor.setModelLanguage(model, lang);
      }

      this.monacoEditor.setModel(model);
      this.setMarkdownPreview(this.activeFileContent || '');
    } catch (e) {
      console.warn('Fallback monaco model creation:', e);
      if (this.monacoModel) {
        this.monacoModel.dispose();
      }
      this.monacoModel = monaco.editor.createModel(this.activeFileContent || '', lang);
      this.monacoEditor.setModel(this.monacoModel);
      this.setMarkdownPreview(this.activeFileContent || '');
    } finally {
      this.isUpdatingModelProgrammatically = false;
    }

    setTimeout(() => {
      if (this.monacoEditor) {
        this.monacoEditor.layout();
      }
    }, 50);
  }

  private updateDiffEditorModels(): void {
    if (typeof monaco === 'undefined') return;

    if (!this.diffEditor && this.viewMode === 'diff') {
      this.setupMonacoEditor();
      return;
    }

    if (!this.diffEditor) return;

    const lang = this.detectLanguage(this.selectedFilePath);

    if (this.originalModel) this.originalModel.dispose();
    if (this.modifiedModel) this.modifiedModel.dispose();

    this.originalModel = monaco.editor.createModel(this.originalContent, lang);
    this.modifiedModel = monaco.editor.createModel(this.modifiedContent, lang);

    if (typeof this.diffEditor.updateOptions === 'function') {
      this.diffEditor.updateOptions({
        readOnly: Boolean(this.activeAiDiff?.truncated)
      });
    }
    this.diffEditor.setModel({
      original: this.originalModel,
      modified: this.modifiedModel
    });
  }

  public saveDraft(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!this.selectedFilePath || !targetId) return;

    if (this.viewMode === 'diff' && this.activeAiDiff?.truncated) {
      this.snackBar.open(
        'Cannot save while viewing a truncated AI diff preview. Exit AI Diff to edit and save the full file.',
        'Dismiss',
        { duration: 5000 }
      );
      return;
    }

    let contentToSave = '';
    if (this.viewMode === 'editor' && this.monacoEditor) {
      contentToSave = this.monacoEditor.getValue();
    } else if (this.viewMode === 'diff' && this.modifiedModel) {
      contentToSave = this.modifiedModel.getValue();
    } else {
      return;
    }

    this.setStatus('Saving file to workspace...', false);

    const savedPath = this.selectedFilePath;
    this.restService.saveGitFile$(targetId, savedPath, contentToSave).subscribe({
      next: () => {
        const tab = this.openTabs.find(t => t.key === this.makeTabKey(targetId, savedPath));
        if (tab) {
          tab.content = contentToSave;
          tab.savedContent = contentToSave;
          tab.isDirty = false;
          tab.loaded = true;
        }
        if (this.activeAiDiff && this.activeAiDiff.repo === targetId && this.activeAiDiff.path === savedPath) {
          this.activeAiDiff = { ...this.activeAiDiff, after: contentToSave };
        }
        this.setStatus(`Successfully saved ${savedPath}`, false);
        this.loadDbMapData();
        this.loadGitStatus();
        this.cdRef.detectChanges();
      },
      error: (err) => {
        this.setStatus(`Error saving file: ${err.message}`, true);
      }
    });
  }

  public openGitStatusDialog(repoOverride?: string): void {
    const targetId = repoOverride || this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    const initialStatus = this.workspaceMap[targetId]?.gitStatus ||
      (targetId === this.selectedRepoFolder ? this.gitStatus : null);

    const dialogRef = this.dialog.open(GitStatusDialogComponent, {
      width: '680px',
      data: {
        projectId: targetId,
        repos: this.orderedWorkspaces.map(w => ({ folderName: w.folderName, isMemoryRepo: w.isMemoryRepo })),
        initialStatus
      }
    });

    dialogRef.afterClosed().subscribe(res => {
      const repo = res?.repo || targetId;
      if (res?.didMutate) {
        this.loadWorkspaceFiles(repo, repo === this.selectedRepoFolder);
        if (repo === this.selectedRepoFolder && this.selectedFilePath) {
          this.loadFileContent();
        }
      } else {
        this.loadGitStatusForWorkspace(repo);
      }

      if (!res?.action) return;

      if (res.action === 'open' && res.filePath) {
        this.openFileInWorkspace(repo, res.filePath, 'editor');
      } else if (res.action === 'diff' && res.filePath) {
        this.openFileInWorkspace(repo, res.filePath, 'diff');
      } else if (res.action === 'commit') {
        if (repo !== this.selectedRepoFolder) {
          this.activateWorkspace(repo, false);
        }
        this.openCommitDialog();
      } else if (res.action === 'push') {
        if (repo !== this.selectedRepoFolder) {
          this.activateWorkspace(repo, false);
        }
        this.pushChanges();
      } else if (res.action === 'pull') {
        if (repo !== this.selectedRepoFolder) {
          this.activateWorkspace(repo, false);
        }
        this.pullRepo();
      } else if (res.action === 'remote') {
        if (repo !== this.selectedRepoFolder) {
          this.activateWorkspace(repo, false);
        }
        this.openRemoteDialog();
      }
    });
  }

  public openCommitDialog(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    const launchDialog = () => {
      this.restService.getGitStatus$(targetId).subscribe({
        next: (status) => {
          this.gitStatus = status;
          const dialogRef = this.dialog.open(GitCommitDialogComponent, {
            width: '620px',
            data: {
              projectId: targetId,
              branch: status.branch || this.currentBranch || 'main',
              files: status.files || [],
              defaultMessage: ''
            }
          });

          dialogRef.afterClosed().subscribe(res => {
            if (res?.action === 'diff' && res.filePath) {
              this.viewMode = 'diff';
              this.openFile(res.filePath);
            } else if (res?.committed) {
              const committedPaths = Array.isArray(res.result?.files) ? res.result.files : undefined;
              this.clearRepoAiSnapshots(targetId, committedPaths);
              const hash = res.result?.commitHash ? ` (${res.result.commitHash})` : '';
              this.setStatus(`Committed locally to '${status.branch}'${hash}. Use Push when ready.`, false);
              this.snackBar.open(`Committed locally${hash}. Not pushed upstream.`, 'Dismiss', { duration: 4000 });
              this.loadProjectFiles();
            } else {
              this.loadGitStatus();
            }
          });
        },
        error: (err) => {
          const rawMsg = err.error?.error || err.message || 'Failed to load git status';
          this.setStatus(`Could not load Git status: ${rawMsg}`, true);
        }
      });
    };

    // Save current editor buffer to disk first if a file is open
    let contentToSave: string | null = null;
    if (this.selectedFilePath) {
      if (this.viewMode === 'editor' && this.monacoEditor) {
        contentToSave = this.monacoEditor.getValue();
      } else if (this.viewMode === 'diff' && this.modifiedModel && !this.activeAiDiff?.truncated) {
        contentToSave = this.modifiedModel.getValue();
      }
    }

    if (this.selectedFilePath && contentToSave !== null && contentToSave !== this.activeFileContent) {
      this.restService.saveGitFile$(targetId, this.selectedFilePath, contentToSave).subscribe({
        next: () => {
          this.activeFileContent = contentToSave!;
          launchDialog();
        },
        error: () => launchDialog()
      });
    } else {
      launchDialog();
    }
  }

  public pushChanges(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    if (!this.hasConfiguredRemote) {
      this.openRemoteDialog();
      return;
    }

    const remoteName = this.gitStatus?.remotes?.[0]?.name || 'origin';
    const branch = this.gitStatus?.branch || this.currentBranch || 'main';
    const aheadText = this.aheadCount > 0 ? ` (${this.aheadCount} commit${this.aheadCount === 1 ? '' : 's'})` : '';
    if (!confirm(`Push branch '${branch}'${aheadText} in '${targetId}' to remote '${remoteName}'?`)) {
      return;
    }

    this.showAuthAction = false;
    this.isLoading = true;
    this.setStatus(`Pushing '${branch}' to '${remoteName}'...`, false);

    this.restService.pushGitChanges$(targetId, {
      remote: remoteName,
      branchName: branch,
      setUpstream: !this.gitStatus?.upstream
    }).subscribe({
      next: (res) => {
        this.isLoading = false;
        this.setStatus(`Successfully pushed '${branch}' to '${remoteName}'`, false);
        this.snackBar.open(`Pushed '${branch}' to '${remoteName}'`, 'Dismiss', { duration: 4000 });
        if (res?.status) {
          this.gitStatus = res.status;
        } else {
          this.loadGitStatus();
        }
      },
      error: (err) => {
        this.isLoading = false;
        const rawMsg = err.error?.error || err.error?.message || err.message || 'Push failed';
        this.handleGitOperationError('Git push', rawMsg);
      }
    });
  }

  public openRemoteDialog(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    if (!targetId) return;

    const dialogRef = this.dialog.open(GitRemoteDialogComponent, {
      width: '540px',
      data: {
        projectId: targetId,
        remotes: this.gitStatus?.remotes || [],
        isMemoryRepo: this.isMemoryRepoSelected
      }
    });

    dialogRef.afterClosed().subscribe(res => {
      if (res?.saved) {
        this.setStatus(`Updated upstream remote for '${targetId}'`, false);
        this.snackBar.open(`Upstream remote saved for '${targetId}'`, 'Dismiss', { duration: 4000 });
        this.loadGitStatus();
      }
    });
  }

  public openCopyToRepoDialog(sourcePath: string, event?: Event, sourceRepoOverride?: string): void {
    if (event) {
      event.stopPropagation();
    }
    const sourceRepo = sourceRepoOverride || this.selectedRepoFolder || this.projectId;
    if (!sourceRepo || !sourcePath) return;

    const isFromMemoryRepo = sourceRepo === this.memoryRepoName;
    // Infer DB from path if browsing visulate-memory (e.g. "pdb21/comments/file.sql")
    const pathParts = sourcePath.split('/');
    const inferredDb = isFromMemoryRepo && pathParts.length > 1 ? pathParts[0] : this.selectedDbConnection;
    const linksForDb = this.getEffectiveLinks().filter(
      l => l.db.toLowerCase() === (inferredDb || '').toLowerCase() || l.db === '*'
    );
    const linkedMap = new Map<string, string>();
    linksForDb.forEach(l => linkedMap.set(l.repo, l.role));

    const targetRepos = this.localRepos
      .filter(r => r.folderName !== sourceRepo && !r.isMemoryRepo)
      .map(r => ({
        folderName: r.folderName,
        linked: linkedMap.has(r.folderName),
        role: linkedMap.get(r.folderName)
      }))
      .sort((a, b) => (a.linked === b.linked ? a.folderName.localeCompare(b.folderName) : a.linked ? -1 : 1));

    if (targetRepos.length === 0) {
      this.snackBar.open('No destination code repository available. Clone or add a repository first.', 'Dismiss', { duration: 5000 });
      return;
    }

    // Build a clean default destination path (strip leading <db>/ prefix when copying from visulate-memory)
    const defaultTargetPath = (isFromMemoryRepo && pathParts.length > 1)
      ? `db/${pathParts.slice(1).join('/')}`
      : sourcePath;

    const dialogRef = this.dialog.open(CopyToRepoDialogComponent, {
      width: '560px',
      data: {
        sourceRepo,
        sourcePath,
        targetRepos,
        defaultTargetRepo: targetRepos[0].folderName,
        defaultTargetPath
      }
    });

    dialogRef.afterClosed().subscribe(res => {
      if (res?.copied) {
        const count = res.copiedFiles?.length || 1;
        this.setStatus(`Copied ${count} file(s) to '${res.targetRepo}' (uncommitted)`, false);
        const snack = this.snackBar.open(
          `Copied ${count} file(s) to '${res.targetRepo}'`,
          `Open ${res.targetRepo}`,
          { duration: 6000 }
        );
        snack.onAction().subscribe(() => {
          this.selectedRepoFolder = res.targetRepo;
          this.projectId = res.targetRepo;
          this.selectedFilePath = res.copiedFiles?.[0] || '';
          this.loadProjectFiles();
        });
      }
    });
  }

  public commitAndPush(): void {
    this.openCommitDialog();
  }

  public runIndexDependencies(): void {
    const targetId = this.selectedRepoFolder || this.projectId;
    this.setStatus('Indexing database-to-code dependencies into visulate-memory...', false);
    this.restService.indexDependencies$(targetId, undefined, this.selectedDbConnection).subscribe({
      next: () => {
        const targetDb = this.selectedDbConnection ? this.selectedDbConnection.toLowerCase().trim() : '_unscoped';
        const savedLoc = `${this.memoryRepoName}/${targetDb}/code-maps/${targetId}/`;
        this.setStatus(`Dependency mapping completed. Saved to ${savedLoc} (app repository untouched)`, false);
        this.loadDbMapData();
        this.loadGitStatus();
      },
      error: (err) => {
        this.setStatus(`Indexing failed: ${err.message}`, true);
      }
    });
  }

  public openDatabaseObject(objName: string): void {
    if (!this.selectedDbConnection || !objName) return;

    if (this.dbMapData && this.dbMapData.objects && this.dbMapData.objects[objName]) {
      const objInfo = this.dbMapData.objects[objName];
      if (objInfo.owner && objInfo.type) {
        this.router.navigate(['/database', this.selectedDbConnection, objInfo.owner, objInfo.type, objName]);
        return;
      }
    }

    const ctx = this.state.getCurrentContext();
    let currentSchema = (ctx && ctx.endpoint === this.selectedDbConnection && ctx.owner) ? ctx.owner : '';

    const ep = this.dbEndpoints?.find(e => e.endpoint === this.selectedDbConnection);
    const isPostgres = (ep && ep.description && ep.description.toLowerCase().includes('postgres')) || this.selectedDbConnection.toLowerCase().includes('postgres');

    if (!currentSchema) {
      currentSchema = isPostgres ? 'public' : '';
    }

    let guessedType = 'TABLE';
    const upper = objName.toUpperCase();
    if (upper.endsWith('_V') || upper.endsWith('_VW') || upper.endsWith('_VIEW')) {
      guessedType = 'VIEW';
    } else if (upper.endsWith('_PKG') || upper.endsWith('_PACKAGE')) {
      guessedType = 'PACKAGE';
    } else if (upper.endsWith('_SEQ')) {
      guessedType = 'SEQUENCE';
    }

    this.restService.getDbSearch$(objName).subscribe({
      next: (searchResults: any) => {
        if (Array.isArray(searchResults) && searchResults.length > 0) {
          const match = searchResults.find((r: any) => r.endpoint === this.selectedDbConnection);
          if (match && match.owner && match.object_type) {
            this.router.navigate(['/database', this.selectedDbConnection, match.owner, match.object_type, match.object_name || objName]);
            return;
          }
        }
        const targetSchema = currentSchema || (isPostgres ? 'public' : '');
        if (targetSchema) {
          this.router.navigate(['/database', this.selectedDbConnection, targetSchema, guessedType, objName]);
        } else {
          this.router.navigate(['/database', this.selectedDbConnection]);
        }
      },
      error: () => {
        const targetSchema = currentSchema || (isPostgres ? 'public' : '');
        if (targetSchema) {
          this.router.navigate(['/database', this.selectedDbConnection, targetSchema, guessedType, objName]);
        } else {
          this.router.navigate(['/database', this.selectedDbConnection]);
        }
      }
    });
  }

  private statusTimer: any = null;

  private setStatus(msg: string, error: boolean, isAuth: boolean = false): void {
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }

    this.statusMessage = msg;
    this.isError = error;
    this.showAuthAction = isAuth;
    try {
      this.cdRef.detectChanges();
    } catch (e) { }

    if (!error && msg) {
      this.statusTimer = setTimeout(() => {
        this.statusMessage = '';
        this.showAuthAction = false;
        try {
          this.cdRef.detectChanges();
        } catch (e) { }
      }, 3000);
    }
  }

  get mappedObjectCount(): number {
    return this.dbMapData?.objects ? Object.keys(this.dbMapData.objects).length : 0;
  }

  public trackByNodePath(index: number, node: FileTreeNode): string {
    return node ? node.path : String(index);
  }

  public trackByString(index: number, item: string): string {
    return item;
  }

  public trackByDbEndpoint(index: number, db: { endpoint: string; description: string }): string {
    return db ? db.endpoint : String(index);
  }

  public trackByRepoFolder(index: number, repo: { folderName: string }): string {
    return repo ? repo.folderName : String(index);
  }
}
