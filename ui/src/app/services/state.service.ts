/* !
 * Copyright 2019, 2024 Visulate LLC. All Rights Reserved.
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

import { Injectable, TemplateRef } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { v4 as uuidv4 } from 'uuid';
import { EndpointListModel } from '../models/endpoint.model';
import { CurrentContextModel, ContextBehaviorSubjectModel } from '../models/current-context.model';

export interface AiFileChange {
  id: string;
  repo: string;
  path: string;
  branch?: string;
  action: 'created' | 'modified' | 'deleted';
  before: string;
  after: string;
  addedLines: number;
  removedLines: number;
  truncated?: boolean;
  timestamp: number;
}

export interface BackgroundJobItem {
  jobId: string;
  sessionId: string;
  promptPreview: string;
  repo?: string;
  branch?: string;
  startedAt: number;
  elapsedSeconds: number;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  currentStatus: string;
  fullText: string;
  error?: string | null;
  insertedToChat?: boolean;
  fileChanges?: AiFileChange[];
}

export interface ForegroundChatProgress {
  isLoading: boolean;
  currentStatus: string | null;
  elapsedTime: number;
  formattedTime: string;
  activeJobId: string | null;
  isDetachingToBackground: boolean;
}

export interface ActiveChatStreamController {
  cancel: () => void;
  moveToBackground: (isAuto?: boolean) => void;
}

@Injectable({
  providedIn: 'root'
})
export class StateService {
  /**
   * Application State Service
   * @description The application uses 2 observables to maintain state:
   * `endpoint$` holds the current list of database endpoints returned from
   * the API server.
   * `currentContext$` holds the menu selection.
   * The currentContext$ observable records the current menu selection,
   * the previous selection and a summary of what changed. Subscribers
   * use the change summary and previous context to determine whether an API
   * call is required.
   */
  private _endpoint = '';
  private _owner = '';
  private _objectType = '';
  private _objectName = '';
  private _filter = '';
  private _showInternal = false;
  private _objectList: string[];
  private _sqlEnabled: boolean;
  private _sessionId: string | null = null;

  private endpointList = new BehaviorSubject<EndpointListModel>(new EndpointListModel());
  private subjectContext =
    new BehaviorSubject<ContextBehaviorSubjectModel>(new ContextBehaviorSubjectModel(
      new CurrentContextModel('', '', '', '', '', false, []),
      new CurrentContextModel('', '', '', '', '', false, []),
      []));
  private sqlEnabled = new BehaviorSubject<boolean>(false);
  private aiEnabledSubject = new BehaviorSubject<boolean>(false);
  private credentialsChanged = new BehaviorSubject<void>(undefined);
  private isChatFullScreen = new BehaviorSubject<boolean>(false);
  private isDarkModeSubject = new BehaviorSubject<boolean>(localStorage.getItem('theme') === 'dark');
  private toggleAccordions = new Subject<boolean>();
  private aiPanelExpandedSubject = new BehaviorSubject<boolean>(false);
  private refreshDatabaseSubject = new Subject<void>();
  private isRefreshingDatabaseSubject = new BehaviorSubject<boolean>(false);

  endpoints$ = this.endpointList.asObservable();
  currentContext$ = this.subjectContext.asObservable();
  sqlEnabled$ = this.sqlEnabled.asObservable();
  aiEnabled$ = this.aiEnabledSubject.asObservable();
  credentialsChanged$ = this.credentialsChanged.asObservable();
  isChatFullScreen$ = this.isChatFullScreen.asObservable();
  toggleAccordions$ = this.toggleAccordions.asObservable();
  isDarkMode$ = this.isDarkModeSubject.asObservable();
  aiPanelExpanded$ = this.aiPanelExpandedSubject.asObservable();
  refreshDatabase$ = this.refreshDatabaseSubject.asObservable();
  isRefreshingDatabase$ = this.isRefreshingDatabaseSubject.asObservable();

  public triggerDatabaseRefresh(): void {
    this.refreshDatabaseSubject.next();
  }

  public setRefreshingDatabase(refreshing: boolean): void {
    this.isRefreshingDatabaseSubject.next(refreshing);
  }

  setDarkMode(isDark: boolean): void {
    this.isDarkModeSubject.next(isDark);
  }

  getIsDarkMode(): boolean {
    return this.isDarkModeSubject.getValue();
  }

  private lastDatabaseUrl: string = '/database';
  private lastSelectedFilePath: string = '';
  private lastSelectedRepoFolder: string = '';
  private lastWorkbenchQueryParams: any = { db: 'pdb21' };
  private memoryRepoName: string = 'visulate-memory';
  private selectedRepoSubject = new BehaviorSubject<string>('');
  selectedRepo$ = this.selectedRepoSubject.asObservable();
  private repoAssociationSubject = new BehaviorSubject<void>(undefined);
  repoAssociation$ = this.repoAssociationSubject.asObservable();
  private associationsSubject = new BehaviorSubject<Array<{ db: string; repo: string; role: string }>>([]);
  associations$ = this.associationsSubject.asObservable();
  private associationsLoaded: boolean = false;
  private workbenchToolbarSubject = new BehaviorSubject<TemplateRef<any> | null>(null);
  workbenchToolbar$ = this.workbenchToolbarSubject.asObservable();
  private workbenchSidenavSubject = new BehaviorSubject<TemplateRef<any> | null>(null);
  workbenchSidenav$ = this.workbenchSidenavSubject.asObservable();
  private sidenavCommandSubject = new Subject<'open' | 'close' | 'toggle'>();
  sidenavCommand$ = this.sidenavCommandSubject.asObservable();

  public setWorkbenchToolbar(tpl: TemplateRef<any> | null): void {
    this.workbenchToolbarSubject.next(tpl);
  }

  public setWorkbenchSidenav(tpl: TemplateRef<any> | null): void {
    this.workbenchSidenavSubject.next(tpl);
  }

  public openSidenav(): void {
    this.sidenavCommandSubject.next('open');
  }

  public closeSidenav(): void {
    this.sidenavCommandSubject.next('close');
  }

  public toggleSidenav(): void {
    this.sidenavCommandSubject.next('toggle');
  }

  public setMemoryRepoName(name: string): void {
    if (name) {
      this.memoryRepoName = name;
    }
  }

  public getMemoryRepoName(): string {
    return this.memoryRepoName || 'visulate-memory';
  }

  public setAssociations(links: Array<{ db: string; repo: string; role: string }>): void {
    this.associationsLoaded = true;
    this.associationsSubject.next(Array.isArray(links) ? links : []);
    this.repoAssociationSubject.next();
    try {
      localStorage.removeItem('visulate_db_repo_associations');
    } catch (_) {}
  }

  public getAssociations(): Array<{ db: string; repo: string; role: string }> {
    return this.associationsSubject.getValue() || [];
  }

  public getReposForDb(endpoint?: string): Array<{ db: string; repo: string; role: string }> {
    const currentDb = endpoint || this._endpoint || this.subjectContext.value?.currentContext?.endpoint;
    if (!currentDb) return [];
    const normDb = currentDb.toLowerCase();
    const links = this.getAssociations();
    const exact = links.filter(l => l.db.toLowerCase() === normDb);
    const wildcard = links.filter(l => l.db === '*' && !exact.some(e => e.repo === l.repo));
    const combined = [...exact, ...wildcard];
    if (combined.length > 0 || this.associationsLoaded) {
      return combined;
    }
    // Legacy localStorage fallback only before server-side associations have loaded
    try {
      const stored = localStorage.getItem('visulate_db_repo_associations');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.dbToRepo?.[currentDb]) {
          return [{ db: currentDb, repo: parsed.dbToRepo[currentDb], role: 'app' }];
        }
      }
    } catch (_) {}
    return [];
  }

  public getDbsForRepo(repo: string): Array<{ db: string; repo: string; role: string }> {
    if (!repo) return [];
    return this.getAssociations().filter(l => l.repo === repo);
  }

  public notifyRepoAssociationChanged(): void {
    this.repoAssociationSubject.next();
  }

  public getAssociatedRepo(endpoint?: string): string {
    const matches = this.getReposForDb(endpoint);
    if (matches.length > 0) {
      return matches[0].repo;
    }
    return '';
  }

  public setSelectedRepo(repo: string): void {
    this.lastSelectedRepoFolder = repo;
    if (this.selectedRepoSubject.getValue() !== repo) {
      this.selectedRepoSubject.next(repo || '');
    }
  }

  public getSelectedRepo(): string {
    const currentSubject = this.selectedRepoSubject.getValue();
    if (currentSubject) return currentSubject;

    const associated = this.getAssociatedRepo();
    if (associated) return associated;

    return this.lastSelectedRepoFolder || '';
  }

  public getLastSelectedRepoFolder(): string {
    return this.getSelectedRepo();
  }


  public setLastDatabaseUrl(url: string): void {
    if (url && url.startsWith('/database')) {
      this.lastDatabaseUrl = url;
    }
  }

  public getLastDatabaseUrl(): string {
    return this.lastDatabaseUrl || '/database';
  }

  public setLastSelectedFile(file: string, repoFolder?: string): void {
    if (file) {
      this.lastSelectedFilePath = file;
      this.lastWorkbenchQueryParams = {
        ...this.lastWorkbenchQueryParams,
        file: file
      };
    }
    if (repoFolder) {
      this.setSelectedRepo(repoFolder);
      this.lastWorkbenchQueryParams = {
        ...this.lastWorkbenchQueryParams,
        projectId: repoFolder
      };
    }
  }

  public getLastSelectedFile(): string {
    return this.lastSelectedFilePath;
  }

  public setLastWorkbenchQueryParams(params: any): void {
    if (params && Object.keys(params).length > 0) {
      this.lastWorkbenchQueryParams = { ...this.lastWorkbenchQueryParams, ...params };
    }
  }

  public deselectDatabase(): void {
    const emptyContext = new CurrentContextModel('', '', '', '', '', false, []);
    this.setCurrentContext(emptyContext);
    this.setSelectedRepo('');
    this.lastDatabaseUrl = '/database';
    this.lastWorkbenchQueryParams = {};
    this.lastSelectedFilePath = '';
  }

  public getLastWorkbenchQueryParams(): any {
    return this.lastWorkbenchQueryParams || { db: this.subjectContext.value?.currentContext?.endpoint || 'pdb21' };
  }

  getCurrentContext() {
    return this.getStoredContext();
  }

  getContextDiff(c1: CurrentContextModel, c2: CurrentContextModel) {
    const returnValue = {
      endpointDiff: (c1.endpoint !== c2.endpoint),
      ownerDiff: (c1.owner !== c2.owner),
      objectTypeDiff: (c1.objectType !== c2.objectType),
      objectNameDiff: (c1.objectName !== c2.objectName),
      filterDiff: (c1.filter !== c2.filter),
      showInternalDiff: (c1.showInternal !== c2.showInternal)
    };
    return returnValue;
  }

  getSqlEnabled() {
    return this._sqlEnabled;
  }

  storeContextValues(context: CurrentContextModel) {
    this._endpoint = context.endpoint;
    this._owner = context.owner;
    this._objectType = context.objectType;
    this._objectName = context.objectName;
    this._filter = context.filter;
    this._showInternal = context.showInternal;
    this._objectList = context.objectList;

    if (context.objectName) {
      this.saveContextInLocalStorage(context);
    }
  }

  getStoredContext() {
    return new CurrentContextModel(this._endpoint, this._owner, this._objectType,
      this._objectName, this._filter, this._showInternal, this._objectList);
  }

  setCurrentContext(context: CurrentContextModel) {
    const priorContext = this.getStoredContext();
    const changeSummary = this.getContextDiff(context, priorContext);
    this.storeContextValues(context);
    this.subjectContext.next(new ContextBehaviorSubjectModel(context, priorContext, changeSummary));

    if (context.endpoint) {
      const linkedRepo = this.getAssociatedRepo(context.endpoint);
      this.setSelectedRepo(linkedRepo || '');
    } else {
      this.setSelectedRepo('');
    }
  }

  saveEndpoints(endpoints: EndpointListModel) {
    this.endpointList.next(endpoints);
  }

  saveSqlEnabled(sqlEnabled: boolean) {
    this._sqlEnabled = sqlEnabled;
    this.sqlEnabled.next(sqlEnabled);
  }

  saveAiEnabled(aiEnabled: boolean) {
    this.aiEnabledSubject.next(aiEnabled);
  }

  saveContextInLocalStorage(context: CurrentContextModel) {
    const maxHistoryLength = 5;
    const contextObject = {
      endpoint: context.endpoint,
      owner: context.owner,
      objectType: context.objectType,
      objectName: context.objectName,
      filter: context.filter
    };

    let history = JSON.parse(localStorage.getItem('objectHistory') || '[]');
    const contextObjectPosn = history.findIndex(obj => obj.objectName === contextObject.objectName &&
      obj.objectType === contextObject.objectType &&
      obj.owner === contextObject.owner &&
      obj.endpoint === contextObject.endpoint);

    if (contextObjectPosn > -1) {
      history.splice(contextObjectPosn, 1);
    }
    if (history.length > maxHistoryLength) {
      history = history.slice(1);
    }
    history.push(contextObject);
    localStorage.setItem('objectHistory', JSON.stringify(history));
  }

  private chatHistory = new BehaviorSubject<{ id?: string, user: string, text: string, type?: string, attachments?: { name: string, content: string, size: number }[], fileChanges?: AiFileChange[] }[]>([]);
  chatHistory$ = this.chatHistory.asObservable();

  private chatDraft: string = '';

  getChatDraft(): string {
    return this.chatDraft;
  }

  setChatDraft(draft: string): void {
    this.chatDraft = draft || '';
  }

  private uploadedFiles = new BehaviorSubject<{ name: string, content: string, size: number }[]>([]);
  uploadedFiles$ = this.uploadedFiles.asObservable();

  private sessionUploadedFiles = new Map<string, string>();
  private latestAiFileChanges = new Map<string, AiFileChange>();
  private aiFileChangedSubject = new Subject<AiFileChange>();
  aiFileChanged$ = this.aiFileChangedSubject.asObservable();
  private openAiDiffSubject = new Subject<AiFileChange>();
  openAiDiff$ = this.openAiDiffSubject.asObservable();
  private openFileRequestSubject = new Subject<{ repo: string; path: string }>();
  openFileRequest$ = this.openFileRequestSubject.asObservable();

  private mergeAiFileChange(prev: AiFileChange, next: AiFileChange): AiFileChange | null {
    // If branch changed between snapshots, start a fresh lifecycle instead of merging across branches
    if (prev.branch && next.branch && prev.branch !== next.branch) {
      return next;
    }
    if (prev.action === 'created' && next.action === 'deleted') {
      return null;
    }
    if (prev.action === 'deleted' && next.action !== 'deleted') {
      if (!prev.truncated && !next.truncated && (prev.before || '') === (next.after || '')) {
        return null;
      }
      return {
        ...next,
        action: 'modified',
        branch: next.branch || prev.branch,
        before: prev.before,
        truncated: Boolean(prev.truncated || next.truncated)
      };
    }
    const netAction: AiFileChange['action'] =
      prev.action === 'created' ? 'created' : next.action;
    return {
      ...next,
      action: netAction,
      branch: next.branch || prev.branch,
      before: prev.before,
      truncated: Boolean(prev.truncated || next.truncated)
    };
  }

  notifyAiFileChanged(change: AiFileChange): void {
    if (!change || !change.path) return;
    const key = `${change.repo || ''}::${change.path}`;
    const prev = this.latestAiFileChanges.get(key);
    if (prev) {
      const merged = this.mergeAiFileChange(prev, change);
      if (!merged) {
        this.latestAiFileChanges.delete(key);
        this.aiFileChangedSubject.next(change);
        return;
      }
      this.latestAiFileChanges.set(key, merged);
      this.aiFileChangedSubject.next(merged);
      return;
    }
    this.latestAiFileChanges.set(key, change);
    this.aiFileChangedSubject.next(change);
  }

  getLatestAiFileChange(repo: string, path: string, branch?: string): AiFileChange | null {
    const entry = this.latestAiFileChanges.get(`${repo || ''}::${path}`) || null;
    if (!entry) return null;
    if (branch && entry.branch && entry.branch !== branch) {
      return null;
    }
    return entry;
  }

  clearLatestAiFileChange(repo: string, path: string): void {
    this.latestAiFileChanges.delete(`${repo || ''}::${path}`);
  }

  clearLatestAiFileChangesForRepo(repo: string, paths?: string[]): void {
    if (!repo) return;
    if (Array.isArray(paths) && paths.length > 0) {
      for (const p of paths) {
        this.latestAiFileChanges.delete(`${repo}::${p}`);
      }
      return;
    }
    const prefix = `${repo}::`;
    for (const key of Array.from(this.latestAiFileChanges.keys())) {
      if (key.startsWith(prefix)) {
        this.latestAiFileChanges.delete(key);
      }
    }
  }

  requestOpenAiDiff(change: AiFileChange): void {
    if (change && change.path) {
      this.openAiDiffSubject.next(change);
    }
  }

  requestOpenFile(repo: string, path: string): void {
    if (path) {
      this.openFileRequestSubject.next({ repo: repo || '', path });
    }
  }

  getChatHistory() {
    return this.chatHistory.getValue();
  }

  getUploadedFiles() {
    return this.uploadedFiles.getValue();
  }

  addUploadedFile(file: { name: string, content: string, size: number }) {
    const current = this.uploadedFiles.getValue();
    const filtered = current.filter(f => f.name !== file.name);
    this.uploadedFiles.next([...filtered, file]);
    // Save original content for diff reference later (bounded to avoid unbounded session memory growth)
    this.sessionUploadedFiles.set(file.name, file.content);
    const MAX_SESSION_FILES = 50;
    if (this.sessionUploadedFiles.size > MAX_SESSION_FILES) {
      const oldestKey = this.sessionUploadedFiles.keys().next().value as string | undefined;
      if (oldestKey) {
        this.sessionUploadedFiles.delete(oldestKey);
      }
    }
  }

  getSessionUploadedFileContent(name: string): string | undefined {
    return this.sessionUploadedFiles.get(name);
  }

  removeUploadedFile(name: string) {
    const current = this.uploadedFiles.getValue();
    this.uploadedFiles.next(current.filter(f => f.name !== name));
    this.sessionUploadedFiles.delete(name);
  }

  clearUploadedFiles() {
    this.uploadedFiles.next([]);
  }

  private chatMessageSeq = 0;

  addMessage(message: { id?: string, user: string, text: string, type?: string, attachments?: { name: string, content: string, size: number }[], fileChanges?: AiFileChange[] }): string {
    const id = message.id || `msg_${++this.chatMessageSeq}_${Date.now()}`;
    const current = this.chatHistory.getValue();
    this.chatHistory.next([...current, { ...message, id }]);
    return id;
  }

  getMessageById(id: string | null | undefined): any {
    if (!id) return null;
    const current = this.chatHistory.getValue();
    return current.find((m: any) => m.id === id) || null;
  }

  updateMessageById(id: string | null | undefined, text: string) {
    if (!id) {
      this.updateLastMessage(text);
      return;
    }
    const current = this.chatHistory.getValue();
    const idx = current.findIndex((m: any) => m.id === id);
    if (idx === -1) return;
    const newHistory = [...current];
    newHistory[idx] = { ...newHistory[idx], text };
    this.chatHistory.next(newHistory);
  }

  appendFileChangeToMessage(id: string | null | undefined, change: AiFileChange) {
    if (!change || !change.path) return;
    if (!id) {
      this.appendFileChangeToLastMessage(change);
      return;
    }
    const current = this.chatHistory.getValue();
    const idx = current.findIndex((m: any) => m.id === id);
    if (idx === -1) return;
    const newHistory = [...current];
    const target = newHistory[idx];
    const existingList = [...(target.fileChanges || [])];
    const fcIdx = existingList.findIndex(fc => fc.repo === change.repo && fc.path === change.path);
    if (fcIdx >= 0) {
      const merged = this.mergeAiFileChange(existingList[fcIdx], change);
      if (merged) {
        existingList[fcIdx] = merged;
      } else {
        existingList.splice(fcIdx, 1);
      }
    } else {
      existingList.push(change);
    }
    newHistory[idx] = { ...target, fileChanges: existingList };
    this.chatHistory.next(newHistory);
  }

  updateLastMessage(text: string) {
    const current = this.chatHistory.getValue();
    if (current.length > 0) {
      const newHistory = [...current];
      const lastIndex = newHistory.length - 1;
      // Create new object reference for the modified message
      newHistory[lastIndex] = { ...newHistory[lastIndex], text: text };
      this.chatHistory.next(newHistory);
    }
  }

  appendFileChangeToLastMessage(change: AiFileChange) {
    if (!change || !change.path) return;
    const current = this.chatHistory.getValue();
    if (current.length === 0) return;
    const newHistory = [...current];
    const lastIndex = newHistory.length - 1;
    const last = newHistory[lastIndex];
    const existingList = [...(last.fileChanges || [])];
    const idx = existingList.findIndex(fc => fc.repo === change.repo && fc.path === change.path);
    if (idx >= 0) {
      const merged = this.mergeAiFileChange(existingList[idx], change);
      if (merged) {
        existingList[idx] = merged;
      } else {
        existingList.splice(idx, 1);
      }
    } else {
      existingList.push(change);
    }
    newHistory[lastIndex] = { ...last, fileChanges: existingList };
    this.chatHistory.next(newHistory);
  }

  private backgroundJobsSubject = new BehaviorSubject<BackgroundJobItem[]>([]);
  backgroundJobs$ = this.backgroundJobsSubject.asObservable();

  private static readonly DEFAULT_FOREGROUND_PROGRESS: ForegroundChatProgress = {
    isLoading: false,
    currentStatus: null,
    elapsedTime: 0,
    formattedTime: '00:00',
    activeJobId: null,
    isDetachingToBackground: false
  };

  private foregroundChatProgressSubject = new BehaviorSubject<ForegroundChatProgress>({
    ...StateService.DEFAULT_FOREGROUND_PROGRESS
  });
  foregroundChatProgress$ = this.foregroundChatProgressSubject.asObservable();
  private activeChatController: ActiveChatStreamController | null = null;

  getForegroundChatProgress(): ForegroundChatProgress {
    return this.foregroundChatProgressSubject.getValue();
  }

  setForegroundChatProgress(patch: Partial<ForegroundChatProgress>): void {
    const prev = this.foregroundChatProgressSubject.getValue();
    this.foregroundChatProgressSubject.next({ ...prev, ...patch });
  }

  resetForegroundChatProgress(): void {
    this.foregroundChatProgressSubject.next({ ...StateService.DEFAULT_FOREGROUND_PROGRESS });
  }

  registerActiveChatController(controller: ActiveChatStreamController): void {
    this.activeChatController = controller;
  }

  clearActiveChatController(controller: ActiveChatStreamController): void {
    if (this.activeChatController === controller) {
      this.activeChatController = null;
    }
  }

  cancelActiveChatStream(): boolean {
    if (this.activeChatController) {
      this.activeChatController.cancel();
      return true;
    }
    return false;
  }

  moveActiveChatToBackground(isAuto: boolean = false): boolean {
    if (this.activeChatController) {
      this.activeChatController.moveToBackground(isAuto);
      return true;
    }
    return false;
  }

  getBackgroundJobs(): BackgroundJobItem[] {
    return this.backgroundJobsSubject.getValue();
  }

  addBackgroundJob(job: BackgroundJobItem): void {
    const current = this.backgroundJobsSubject.getValue();
    const filtered = current.filter(j => j.jobId !== job.jobId);
    this.backgroundJobsSubject.next([job, ...filtered]);
  }

  updateBackgroundJob(jobId: string, patch: Partial<BackgroundJobItem>): void {
    const current = this.backgroundJobsSubject.getValue();
    let changed = false;
    const updated = current.map(j => {
      if (j.jobId === jobId) {
        changed = true;
        return { ...j, ...patch };
      }
      return j;
    });
    if (changed) {
      this.backgroundJobsSubject.next(updated);
    }
  }

  removeBackgroundJob(jobId: string): void {
    const current = this.backgroundJobsSubject.getValue();
    this.backgroundJobsSubject.next(current.filter(j => j.jobId !== jobId));
  }

  clearChatHistory() {
    this.chatHistory.next([]);
    this.chatDraft = '';
    this.clearSessionId();
    this.clearUploadedFiles();
    this.sessionUploadedFiles.clear();
  }

  getSessionId(): string {
    if (!this._sessionId) {
      this._sessionId = sessionStorage.getItem('ai-session-id');
      if (!this._sessionId) {
        this._sessionId = uuidv4();
        sessionStorage.setItem('ai-session-id', this._sessionId);
      }
    }
    return this._sessionId;
  }

  setSessionId(id: string) {
    this._sessionId = id;
    sessionStorage.setItem('ai-session-id', id);
  }

  clearSessionId() {
    this._sessionId = null;
    sessionStorage.removeItem('ai-session-id');
  }

  private authTokens: { [database: string]: string } = {};

  private loadAuthTokens() {
    try {
      const saved = sessionStorage.getItem('visulate-auth-tokens');
      if (saved) {
        this.authTokens = JSON.parse(saved);
      }
    } catch (e) {
      console.warn('Failed to load auth tokens from sessionStorage', e);
      this.authTokens = {};
    }
  }

  private saveAuthTokens() {
    try {
      sessionStorage.setItem('visulate-auth-tokens', JSON.stringify(this.authTokens));
    } catch (e) {
      console.warn('Failed to save auth tokens to sessionStorage', e);
    }
  }

  setAuthToken(database: string, token: string) {
    if (!this.authTokens) this.authTokens = {};
    this.authTokens[database] = token;
    this.saveAuthTokens();
    this.credentialsChanged.next();
  }
  
  getAuthToken(database: string): string | null {
    if (Object.keys(this.authTokens).length === 0) {
      this.loadAuthTokens();
    }
    return this.authTokens[database] || null;
  }
  
  getAllAuthTokens(): { [database: string]: string } {
    if (Object.keys(this.authTokens).length === 0) {
      this.loadAuthTokens();
    }
    return { ...this.authTokens };
  }
  
  clearAuthTokens() {
    this.authTokens = {};
    sessionStorage.removeItem('visulate-auth-tokens');
    this.credentialsChanged.next();
  }
  
  clearAuthToken(database: string) {
    delete this.authTokens[database];
    this.saveAuthTokens();
    this.credentialsChanged.next();
  }

  notifyCredentialsChanged() {
    this.credentialsChanged.next();
  }

  toggleChatFullScreen() {
    this.isChatFullScreen.next(!this.isChatFullScreen.getValue());
  }

  getIsChatFullScreen(): boolean {
    return this.isChatFullScreen.getValue();
  }

  setAccordionsState(expanded: boolean) {
    this.toggleAccordions.next(expanded);
  }

  getAiPanelExpanded(): boolean {
    return this.aiPanelExpandedSubject.getValue();
  }

  setAiPanelExpanded(expanded: boolean): void {
    this.aiPanelExpandedSubject.next(expanded);
  }

}
