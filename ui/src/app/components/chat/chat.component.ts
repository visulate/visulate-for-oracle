import { Component, OnInit, Input, Output, EventEmitter, ElementRef, ViewChild, OnChanges, SimpleChanges, OnDestroy, NgZone, ChangeDetectorRef, TemplateRef, ViewContainerRef, AfterViewInit, ChangeDetectionStrategy, EmbeddedViewRef } from '@angular/core';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { FormBuilder, FormGroup } from '@angular/forms';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { StateService, BackgroundJobItem, AiFileChange, ForegroundChatProgress, ActiveChatStreamController } from '../../services/state.service';
import { RestService } from '../../services/rest.service';
import { MatDialog } from '@angular/material/dialog';
import { CredentialDialogComponent } from '../../components/credential-dialog/credential-dialog.component';
import { DiffDialogComponent } from '../../components/diff-dialog/diff-dialog.component';
import { FileViewerDialogComponent } from '../../components/file-viewer-dialog/file-viewer-dialog.component';
import { Router } from '@angular/router';
import { MatSnackBar } from '@angular/material/snack-bar';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../environments/environment';

@Component({
  selector: 'app-chat',
  templateUrl: './chat.component.html',
  styleUrls: ['./chat.component.css'],
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: false
})
export class ChatComponent implements OnInit, OnChanges, OnDestroy, AfterViewInit {
  @Input() currentContext: any;
  @Input() currentObject: any;
  @Input() agent: string;
  @Output() fileSelect = new EventEmitter<string>();
  @ViewChild('messageContainer') private messageContainer: ElementRef;
  @ViewChild('chatTemplate') chatTemplate: TemplateRef<any>;

  portal: TemplatePortal;
  private overlayRef: OverlayRef;
  private overlayViewRef: EmbeddedViewRef<any> | null = null;

  chatForm: FormGroup;
  messages$ = this.stateService.chatHistory$;
  uploadedFiles$ = this.stateService.uploadedFiles$;
  backgroundJobs$ = this.stateService.backgroundJobs$;
  isLoading: boolean = false;
  isFullScreen: boolean = false;
  currentStatus: string | null = null;
  private chunkBuffer: string = '';
  elapsedTime: number = 0;
  private timerInterval: any;
  formattedTime: string = '00:00';

  activeJobId: string | null = null;
  isDetachingToBackground: boolean = false;
  autoBackgroundAfterSeconds: number = 205;
  private activePromptPreview: string = '';
  private activeSessionId: string = '';
  private activeRepo: string = '';
  private activeBranch: string = '';
  private activeStreamingMessageId: string | null = null;
  private foregroundStreamSeq: number = 0;
  private pendingDetachOutcome: { type: 'complete' } | { type: 'error'; error: any } | null = null;
  private isDestroyed: boolean = false;

  private pollInterval: any = null;
  private bgTimerInterval: any = null;
  private static mountedInstances = new Set<ChatComponent>();
  private static activeBackgroundPollerOwner: ChatComponent | null = null;
  private static sharedInFlightJobPolls = new Set<string>();
  private static sharedSeenBgFileChanges = new Set<string>();

  private static activeFullScreenOwner: ChatComponent | null = null;
  private static pendingFullScreenOwner: ChatComponent | null = null;

  private abortController: AbortController | null = null;
  private ownsActiveForegroundStream: boolean = false;
  private readonly streamController: ActiveChatStreamController = {
    cancel: () => this.cancelGeneration(),
    moveToBackground: (isAuto?: boolean) => this.moveToBackground(isAuto)
  };
  private unsubscribe$ = new Subject<void>();

  constructor(
    private fb: FormBuilder,
    private restService: RestService,
    private stateService: StateService,
    private dialog: MatDialog,
    private router: Router,
    private zone: NgZone,
    private cdr: ChangeDetectorRef,
    private overlay: Overlay,
    private viewContainerRef: ViewContainerRef,
    private snackBar: MatSnackBar,
    private http: HttpClient,
    private hostElementRef: ElementRef
  ) {
    const initialDraft = typeof this.stateService.getChatDraft === 'function'
      ? this.stateService.getChatDraft()
      : '';
    this.chatForm = this.fb.group({
      message: [initialDraft]
    });
  }

  openCredentialsDialog(): void {
    const dialogRef = this.dialog.open(CredentialDialogComponent, {
      width: '400px',
      data: { database: this.currentContext?.endpoint || '' }
    });

    dialogRef.afterClosed().subscribe(result => {
      if (result && result.token) {
        this.stateService.addMessage({ user: 'System', text: `Authentication successful for ${result.database}. Token received and stored.` });
        this.stateService.setAuthToken(result.database, result.token);
      }
    });
  }

  private isCodeFileLink(href: string): boolean {
    if (!href) return false;
    if (href.startsWith('/workbench') || href.startsWith('workbench')) return true;
    const cleanPath = href.split('?')[0].split('#')[0];
    const fileExtensions = /\.(md|markdown|sql|pkb|pks|pls|plsql|js|ts|json|py|java|c|cpp|h|cs|html|css|scss|xml|yaml|yml|sh|bash|txt|log|properties|conf|ini|env)$/i;
    return fileExtensions.test(cleanPath);
  }

  handleLinkClick(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    const anchor = target.tagName === 'A' ? target : target.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (!href) return;

    // 1. Code file or workbench link: open in Application Workbench editor
    if (!href.startsWith('/download') && !href.startsWith('http://') && !href.startsWith('https://') && !href.startsWith('mailto:') && !href.startsWith('/database') && !href.startsWith('database') && this.isCodeFileLink(href) && (href.startsWith('/workbench') || href.startsWith('workbench') || !!this.currentRepo)) {
      event.preventDefault();
      event.stopPropagation();

      let filePath = href;
      if (href.includes('file=')) {
        const match = href.match(/[?&]file=([^&#]+)/);
        if (match) {
          filePath = decodeURIComponent(match[1]);
        }
      }
      if (!filePath.startsWith('/workbench')) {
        filePath = filePath.replace(/^\/+/, '');
        if (this.currentRepo && filePath.startsWith(this.currentRepo + '/')) {
          filePath = filePath.substring(this.currentRepo.length + 1);
        }
      }

      this.fileSelect.emit(filePath);

      const targetRepo = this.currentRepo;
      const queryParams: any = {
        file: filePath
      };
      if (targetRepo) {
        queryParams.projectId = targetRepo;
      }
      if (this.currentContext?.endpoint) {
        queryParams.db = this.currentContext.endpoint;
      }
      this.stateService.setLastSelectedFile(filePath, targetRepo || undefined);
      this.stateService.setLastWorkbenchQueryParams(queryParams);

      const currentUrl = this.router.url || '';
      if (!currentUrl.includes('/workbench')) {
        if (this.isFullScreen) {
          this.stateService.toggleChatFullScreen();
        }
        this.router.navigate(['/workbench'], { queryParams });
      } else {
        this.router.navigate([], {
          queryParams: { file: filePath },
          queryParamsHandling: 'merge',
          replaceUrl: true
        });
      }
      return;
    }

    // 2. Database catalog link (must not be a file)
    if (href.startsWith('/database') || href.startsWith('database')) {
      event.preventDefault();
      const path = href.startsWith('/') ? href : '/' + href;
      this.router.navigateByUrl(path);
      return;
    }

    // 3. Download or external links
    if (href.startsWith('/download') || href.startsWith('http')) {
      event.preventDefault();
      const downloadMatch = href.match(/\/download\/[^/]+\/([^/?#]+)/);
      if (href.startsWith('/download') && downloadMatch) {
        const filename = decodeURIComponent(downloadMatch[1]);
        let originalContent = this.stateService.getSessionUploadedFileContent(filename);

        if (originalContent === undefined) {
          if (this.currentContext && this.currentContext.objectName && this.currentObject) {
            const baseFilename = filename.split('.')[0].toLowerCase();
            const objName = this.currentContext.objectName.toLowerCase();
            if (baseFilename === objName || filename.toLowerCase().includes(objName)) {
              const sourceProp = this.currentObject.objectProperties?.find((p: any) =>
                p.title === 'Source' || p.title === 'Trigger Body' || p.title === 'Body'
              );
              if (sourceProp && sourceProp.rows) {
                originalContent = sourceProp.rows.map((row: any) => row.Text || '').join('');
              }
            }
          }
        }

        if (originalContent !== undefined) {
          this.http.get(href, { responseType: 'text' }).subscribe({
            next: (modifiedContent: string) => {
              this.dialog.open(DiffDialogComponent, {
                data: {
                  filename: filename,
                  originalContent: originalContent,
                  modifiedContent: modifiedContent
                },
                width: '90vw',
                maxWidth: '1200px',
                panelClass: 'visulate-diff-dialog-panel'
              });
            },
            error: (err) => {
              console.error('Failed to fetch modified file content', err);
              this.snackBar.open(`Failed to load modified file "${filename}"`, 'Close', { duration: 5000 });
            }
          });
          return;
        }
      }
      window.open(href, '_blank');
      return;
    }

    // Default safety: prevent accidental relative link navigation to nonexistent routes
    event.preventDefault();
  }


  private detectViewChanges(): void {
    try {
      this.cdr.detectChanges();
    } catch (_) {}
    if (this.overlayViewRef && !this.overlayViewRef.destroyed) {
      try {
        this.overlayViewRef.detectChanges();
      } catch (_) {}
    }
  }

  private syncForegroundProgress(): void {
    if (typeof this.stateService.setForegroundChatProgress === 'function') {
      this.stateService.setForegroundChatProgress({
        isLoading: this.isLoading,
        currentStatus: this.currentStatus,
        elapsedTime: this.elapsedTime,
        formattedTime: this.formattedTime,
        activeJobId: this.activeJobId,
        isDetachingToBackground: this.isDetachingToBackground
      });
    }
  }

  private isHostVisible(): boolean {
    const el: HTMLElement | null = this.hostElementRef?.nativeElement || null;
    if (!el) return true;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) {
      return false;
    }
    return el.offsetParent !== null;
  }

  ngOnInit(): void {
    this.chatForm.get('message')?.valueChanges
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe((val: string | null) => {
        if (typeof this.stateService.setChatDraft === 'function') {
          this.stateService.setChatDraft(val || '');
        }
      });

    if (this.stateService.foregroundChatProgress$) {
      this.stateService.foregroundChatProgress$
        .pipe(takeUntil(this.unsubscribe$))
        .subscribe((progress: ForegroundChatProgress) => {
          if (!progress || this.ownsActiveForegroundStream) {
            return;
          }
          this.isLoading = progress.isLoading;
          this.currentStatus = progress.currentStatus;
          this.elapsedTime = progress.elapsedTime;
          this.formattedTime = progress.formattedTime;
          this.activeJobId = progress.activeJobId;
          this.isDetachingToBackground = progress.isDetachingToBackground;
          this.detectViewChanges();
        });
    }

    this.stateService.isChatFullScreen$
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe((isFullScreen: boolean) => {
        if (isFullScreen) {
          // Only one ChatComponent instance may own the fullscreen overlay at a time.
          // Prevent a hidden instance (e.g. inactive Database/Application tab) from hijacking
          // the overlay on top of the active streaming chat.
          if (ChatComponent.activeFullScreenOwner && ChatComponent.activeFullScreenOwner !== this) {
            return;
          }
          if (ChatComponent.pendingFullScreenOwner && ChatComponent.pendingFullScreenOwner !== this) {
            return;
          }
          const isExplicitOwner = ChatComponent.pendingFullScreenOwner === this;
          if (!isExplicitOwner && !this.isHostVisible()) {
            return;
          }
          ChatComponent.activeFullScreenOwner = this;
          ChatComponent.pendingFullScreenOwner = null;
          this.isFullScreen = true;
          this.showFullScreen();
          this.detectViewChanges();
        } else {
          ChatComponent.pendingFullScreenOwner = null;
          const wasOwner = ChatComponent.activeFullScreenOwner === this;
          if (wasOwner) {
            ChatComponent.activeFullScreenOwner = null;
          }
          const hadOverlay = !!(this.overlayRef && this.overlayRef.hasAttached());
          if (this.isFullScreen || wasOwner || hadOverlay) {
            this.isFullScreen = false;
            this.hideFullScreen();
            this.detectViewChanges();
          }
        }
      });

    this.stateService.credentialsChanged$
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe(() => {
        this.detectViewChanges();
      });

    this.messages$
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe(() => {
        setTimeout(() => this.scrollToBottom(), 50);
      });

    ChatComponent.mountedInstances.add(this);
    this.backgroundJobs$
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe((jobs: BackgroundJobItem[]) => {
        const hasRunning = jobs.some(j => j.status === 'running');
        if (hasRunning) {
          this.ensureBackgroundPollerRunning();
        } else {
          this.stopBackgroundPolling();
        }
        this.detectViewChanges();
      });
  }

  ngAfterViewInit() {
    this.portal = new TemplatePortal(this.chatTemplate, this.viewContainerRef);
    if (this.isFullScreen && ChatComponent.activeFullScreenOwner === this) {
      this.showFullScreen();
    } else {
      this.detectViewChanges(); // Fix initial "blank screen" by triggering CD for portal outlet
    }
  }

  private showFullScreen() {
    if (!this.portal) {
      // If portal isn't initialized yet (e.g. initial load in fullscreen),
      // wait until ngAfterViewInit runs.
      return;
    }

    if (!this.overlayRef) {
      this.overlayRef = this.overlay.create({
        height: '100dvh',
        width: '100vw',
        positionStrategy: this.overlay.position().global().centerHorizontally().centerVertically(),
        hasBackdrop: true,
        panelClass: ['chat-fullscreen-overlay', 'cdk-overlay-pane-fullscreen']
      });
    }

    if (!this.overlayRef.hasAttached()) {
      if (this.portal.isAttached) {
        this.portal.detach(); // Detach from inline outlet before moving to overlay
      }
      this.overlayViewRef = this.overlayRef.attach(this.portal);
    }
    document.body.style.overflow = 'hidden';
    document.body.classList.add('chat-fullscreen-active');
    this.detectViewChanges();
    setTimeout(() => {
      this.detectViewChanges();
      this.scrollToBottom();
    }, 0);
  }

  private hideFullScreen() {
    if (this.overlayRef && this.overlayRef.hasAttached()) {
      this.overlayRef.detach();
    }
    this.overlayViewRef = null;
    // Note: The template's [cdkPortalOutlet] will re-attach the portal automatically
    // because its *ngIf becomes true and we call detectViewChanges().
    if (!ChatComponent.activeFullScreenOwner) {
      document.body.style.overflow = '';
      document.body.classList.remove('chat-fullscreen-active');
    }
    this.detectViewChanges();
    setTimeout(() => {
      this.detectViewChanges();
      this.scrollToBottom();
    }, 0);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes.currentContext) {
      this.currentContext = changes.currentContext.currentValue;
    }
    // We don't necessarily need to clear chat on object change if we want global history,
    // but typically users might want context separation.
    // For now, per requirements, we maintain state.
  }

  ngOnDestroy(): void {
    this.isDestroyed = true;
    ChatComponent.mountedInstances.delete(this);
    if (ChatComponent.pendingFullScreenOwner === this) {
      ChatComponent.pendingFullScreenOwner = null;
    }
    if (ChatComponent.activeFullScreenOwner === this) {
      ChatComponent.activeFullScreenOwner = null;
      document.body.style.overflow = '';
      document.body.classList.remove('chat-fullscreen-active');
    }
    if (this.isFullScreen) {
      this.stateService.toggleChatFullScreen(); // Reset global state if destroyed while active
    }
    if (this.ownsActiveForegroundStream) {
      const orphanedJobId = this.activeJobId;
      const abortCtrl = this.abortController;
      this.abortController = null;
      const wasLoading = this.isLoading;
      this.foregroundStreamSeq++;
      if (orphanedJobId && wasLoading && typeof this.restService.detachAiJob$ === 'function') {
        const startedAt = Date.now() - Math.max(0, this.elapsedTime) * 1000;
        const sessionId = this.activeSessionId || this.stateService.getSessionId();
        const promptPreview = this.activePromptPreview || 'Background task';
        const repo = this.activeRepo || undefined;
        const branch = this.activeBranch || undefined;
        const elapsedSeconds = this.elapsedTime;
        const currentStatus = this.currentStatus || 'Running in background...';
        // Detach on the server BEFORE aborting the foreground stream so the server
        // does not cancel the job upon disconnect.
        this.restService.detachAiJob$(orphanedJobId).subscribe({
          next: () => {
            if (abortCtrl) abortCtrl.abort();
            this.stateService.addBackgroundJob({
              jobId: orphanedJobId,
              sessionId,
              promptPreview,
              repo,
              branch,
              startedAt,
              elapsedSeconds,
              status: 'running',
              currentStatus,
              fullText: '',
              error: null,
              insertedToChat: false
            });
          },
          error: (err) => {
            if (abortCtrl) abortCtrl.abort();
            this.snackBar.open(
              `Could not move active task to background: ${err?.error?.error || err?.message || 'Unknown error'}`,
              'Dismiss',
              { duration: 5000 }
            );
          }
        });
      } else if (abortCtrl) {
        abortCtrl.abort();
      }
      this.isLoading = false;
      this.activeJobId = null;
      this.isDetachingToBackground = false;
      this.currentStatus = null;
      this.activeStreamingMessageId = null;
      this.ownsActiveForegroundStream = false;
      if (typeof this.stateService.clearActiveChatController === 'function') {
        this.stateService.clearActiveChatController(this.streamController);
      }
      this.syncForegroundProgress();
    }
    if (this.overlayRef) {
      this.overlayRef.dispose();
    }
    this.overlayViewRef = null;
    this.unsubscribe$.next();
    this.unsubscribe$.complete();
    this.stopTimer();
    const wasPollerOwner = ChatComponent.activeBackgroundPollerOwner === this;
    this.stopBackgroundPolling();
    if (wasPollerOwner) {
      const hasRunning = this.stateService.getBackgroundJobs().some(j => j.status === 'running');
      if (hasRunning) {
        const nextOwner = ChatComponent.mountedInstances.values().next().value as ChatComponent | undefined;
        if (nextOwner && !nextOwner.isDestroyed) {
          nextOwner.ensureBackgroundPollerRunning();
        }
      }
    }
  }

  private startTimer(initialElapsedSeconds: number = 0) {
    this.elapsedTime = initialElapsedSeconds;
    this.formattedTime = this.formatElapsed(this.elapsedTime);
    this.syncForegroundProgress();
    this.stopTimer();
    this.timerInterval = setInterval(() => {
      this.elapsedTime++;
      this.formattedTime = this.formatElapsed(this.elapsedTime);
      // Proactively switch long-running foreground tasks to background mode before the 240s server timeout
      if (
        this.isLoading &&
        this.activeJobId &&
        !this.isDetachingToBackground &&
        this.elapsedTime >= this.autoBackgroundAfterSeconds
      ) {
        this.moveToBackground(true);
        return;
      }
      this.syncForegroundProgress();
      this.detectViewChanges();
    }, 1000);
  }

  public formatElapsed(seconds: number): string {
    const safeSec = Math.max(0, Math.floor(seconds || 0));
    const minutes = Math.floor(safeSec / 60);
    const secs = safeSec % 60;
    return `${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }

  public trackByJobId(_index: number, job: BackgroundJobItem): string {
    return job.jobId;
  }

  private stopTimer() {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }


  handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault(); // Prevent default newline
      if (this.chatForm.valid && !this.isLoading) {
        this.sendMessage();
      }
    }
  }

  get currentRepo(): string {
    if (this.currentContext?.projectId) {
      return this.currentContext.projectId;
    }
    if (!this.currentContext?.endpoint) {
      return '';
    }
    return this.stateService.getAssociatedRepo(this.currentContext.endpoint) || '';
  }

  openRepoInWorkbench(): void {
    if (!this.currentRepo) return;
    if (this.isFullScreen) {
      this.stateService.toggleChatFullScreen();
    }
    const queryParams: any = {
      projectId: this.currentRepo
    };
    if (this.currentContext?.endpoint) {
      queryParams.db = this.currentContext.endpoint;
    }
    this.stateService.setLastWorkbenchQueryParams(queryParams);
    this.router.navigate(['/workbench'], { queryParams });
  }

  sendMessage(specificMessage?: string): void {
    const userMessage = specificMessage || this.chatForm.get('message')?.value;
    if (!userMessage || !userMessage.trim()) return;

    if (this.isLoading) {
      this.snackBar.open(
        'A response is currently streaming. Click "Background" to run it in parallel, or wait for it to finish.',
        'Dismiss',
        { duration: 4000 }
      );
      return;
    }

    const currentAttachments = [...this.stateService.getUploadedFiles()];
    // Add user message to state
    this.stateService.addMessage({ user: 'You', text: userMessage, attachments: currentAttachments });
    if (!specificMessage) {
      this.chatForm.reset({ message: '' });
      if (typeof this.stateService.setChatDraft === 'function') {
        this.stateService.setChatDraft('');
      }
    }

    const streamSeq = ++this.foregroundStreamSeq;
    const sessionId = this.stateService.getSessionId();
    this.activePromptPreview = userMessage.trim().replace(/\s+/g, ' ').slice(0, 96);
    this.activeSessionId = sessionId;
    this.activeRepo = this.currentRepo || this.currentContext?.projectId || '';
    this.activeBranch = this.currentContext?.branch || '';

    this.isLoading = true;
    this.ownsActiveForegroundStream = true;
    if (typeof this.stateService.registerActiveChatController === 'function') {
      this.stateService.registerActiveChatController(this.streamController);
    }
    this.currentStatus = null;
    this.chunkBuffer = '';
    this.activeJobId = null;
    this.isDetachingToBackground = false;
    this.startTimer();
    this.abortController = new AbortController();

    // Create initial agent message placeholder and track its stable ID
    this.pendingDetachOutcome = null;
    const msgId = this.stateService.addMessage({ user: 'Visulate', text: '' });
    this.activeStreamingMessageId = typeof msgId === 'string' ? msgId : null;

    // Prepare lightweight context
    const context = {
      ...(this.currentContext || {}),
      endpoint: this.currentContext?.endpoint,
      owner: this.currentContext?.owner,
      objectType: this.currentContext?.objectType,
      objectName: this.currentContext?.objectName,
      filter: this.currentContext?.filter,
      objectList: this.currentContext?.objectList,
      currentObject: this.currentObject,
      authToken: this.stateService.getAuthToken(this.currentContext?.endpoint), // Get current token
      dbCredentials: sessionStorage.getItem('visulate-credentials'), // Get ALL raw credentials for dynamic token creation
      chatHistory: this.stateService.getChatHistory().map(m => ({ role: m.user === 'You' ? 'user' : 'model', parts: [{ text: m.text }] })).slice(0, -1), // Exclude current empty response
      session_id: sessionId, // Include session_id from state
      attachments: this.stateService.getUploadedFiles(), // Include file attachments
      projectId: this.activeRepo || undefined, // Active repository
      branch: this.activeBranch || undefined,
      activeFile: this.currentContext?.activeFile,
      selectedDirectory: this.currentContext?.selectedDirectory,
      fileDbObjects: this.currentContext?.fileDbObjects,
      activeFileContent: this.currentContext?.activeFileContent
    };

    // Clear uploaded files after adding to context so UI resets
    this.stateService.clearUploadedFiles();

    // Need to send lightweight context, Agent will use tools to get details.

    this.activeJobId = null;
    this.isDetachingToBackground = false;
    this.detectViewChanges();

    this.restService.chatStream(
      userMessage,
      context,
      this.agent,
      (chunk) => {
        this.zone.run(() => {
          if (streamSeq !== this.foregroundStreamSeq || this.isDestroyed) {
            return;
          }
          if (this.isDetachingToBackground) {
            return;
          }
          this.chunkBuffer += chunk;

          const updateStreamMsg = (text: string) => {
            if (this.activeStreamingMessageId && typeof this.stateService.updateMessageById === 'function') {
              this.stateService.updateMessageById(this.activeStreamingMessageId, text);
            } else {
              this.stateService.updateLastMessage(text);
            }
          };
          const getStreamMsgText = (): string => {
            if (this.activeStreamingMessageId && typeof this.stateService.getMessageById === 'function') {
              const target = this.stateService.getMessageById(this.activeStreamingMessageId);
              if (target) return target.text || '';
            }
            const currentHistory = this.stateService.getChatHistory();
            const lastMsg = currentHistory[currentHistory.length - 1];
            return lastMsg?.text || '';
          };
          const appendStreamFileChange = (change: AiFileChange) => {
            if (this.activeStreamingMessageId && typeof this.stateService.appendFileChangeToMessage === 'function') {
              this.stateService.appendFileChangeToMessage(this.activeStreamingMessageId, change);
            } else {
              this.stateService.appendFileChangeToLastMessage(change);
            }
          };

          // Process full lines from the buffer
          if (this.chunkBuffer.includes('\n')) {
            const lines = this.chunkBuffer.split('\n');
            // Keep the last partial line in the buffer
            this.chunkBuffer = lines.pop() || '';

            for (const line of lines) {
              if (line.includes('▌AUTO_BACKGROUND:')) {
                const rawJson = line.split('▌AUTO_BACKGROUND:').slice(1).join('▌AUTO_BACKGROUND:').trim();
                let parsed: any = {};
                try {
                  parsed = JSON.parse(rawJson);
                } catch (_) {}
                const targetJobId = parsed?.jobId || this.activeJobId;
                if (targetJobId) {
                  this.promoteForegroundJobToTray(
                    targetJobId,
                    {
                      status: 'running',
                      currentStatus: this.currentStatus || 'Running in background...',
                      elapsedSeconds: typeof parsed?.elapsedSeconds === 'number' ? parsed.elapsedSeconds : this.elapsedTime
                    },
                    false,
                    true
                  );
                  return;
                }
              } else if (line.includes('▌FILE_CHANGE:')) {
                const rawJson = line.split('▌FILE_CHANGE:').slice(1).join('▌FILE_CHANGE:').trim();
                try {
                  const parsed: AiFileChange = JSON.parse(rawJson);
                  if (parsed && parsed.path) {
                    if (!parsed.branch && this.activeBranch) {
                      parsed.branch = this.activeBranch;
                    }
                    appendStreamFileChange(parsed);
                    this.stateService.notifyAiFileChanged(parsed);
                  }
                } catch (parseErr) {
                  console.warn('Could not parse AI file change payload', parseErr);
                }
              } else if (line.includes('▌STATUS:')) {
                this.currentStatus = line.replace(/▌STATUS:\s*/g, '').trim();
                this.syncForegroundProgress();
              } else if (line.includes('▌ERROR:')) {
                const errorMsg = line.replace(/▌ERROR:\s*/g, '').trim();
                updateStreamMsg('Error: ' + errorMsg);
                this.isLoading = false;
                this.ownsActiveForegroundStream = false;
                if (typeof this.stateService.clearActiveChatController === 'function') {
                  this.stateService.clearActiveChatController(this.streamController);
                }
                this.activeJobId = null;
                this.activeStreamingMessageId = null;
                this.currentStatus = null;
                this.stopTimer();
                this.syncForegroundProgress();
              } else {
                updateStreamMsg(getStreamMsgText() + line + '\n');
              }
            }
          } else if (!this.chunkBuffer.includes('▌')) {
            if (this.chunkBuffer.length > 50 && !this.chunkBuffer.startsWith('▌')) {
              updateStreamMsg(getStreamMsgText() + this.chunkBuffer);
              this.chunkBuffer = '';
            }
          }
          this.detectViewChanges();
        });
      },
      () => {
        this.zone.run(() => {
          if (streamSeq !== this.foregroundStreamSeq || this.isDestroyed) {
            return;
          }
          if (this.isDetachingToBackground) {
            this.pendingDetachOutcome = { type: 'complete' };
            return;
          }
          this.finalizeForegroundStream();
        });
      },
      (error) => {
        this.zone.run(() => {
          if (streamSeq !== this.foregroundStreamSeq || this.isDestroyed) {
            return;
          }
          if (this.isDetachingToBackground) {
            this.pendingDetachOutcome = { type: 'error', error };
            return;
          }
          // Auto-recover into Background Tasks tray if the stream dropped mid-flight while a job ID is active
          if (error?.name !== 'AbortError' && this.activeJobId && typeof this.restService.getAiJobStatus$ === 'function') {
            const recoverJobId = this.activeJobId;
            this.restService.getAiJobStatus$(recoverJobId)
              .pipe(takeUntil(this.unsubscribe$))
              .subscribe({
                next: (jobRes) => {
                  if (streamSeq !== this.foregroundStreamSeq || this.isDestroyed) return;
                  if (jobRes && (jobRes.status === 'running' || jobRes.status === 'completed')) {
                    this.promoteForegroundJobToTray(recoverJobId, jobRes, true);
                    return;
                  }
                  this.handleStreamFailure(error);
                },
                error: () => {
                  if (streamSeq === this.foregroundStreamSeq && !this.isDestroyed) {
                    this.handleStreamFailure(error);
                  }
                }
              });
            return;
          }
          this.handleStreamFailure(error);
        });
      },
      (returnedSessionId) => {
        if (streamSeq === this.foregroundStreamSeq) {
          this.activeSessionId = returnedSessionId;
          this.stateService.setSessionId(returnedSessionId);
        }
      },
      this.abortController.signal,
      (jobId) => {
        this.zone.run(() => {
          if (streamSeq === this.foregroundStreamSeq) {
            this.activeJobId = jobId;
            this.syncForegroundProgress();
            this.detectViewChanges();
          }
        });
      },
      (serverAutoBgSeconds) => {
        if (streamSeq === this.foregroundStreamSeq && serverAutoBgSeconds > 0) {
          this.autoBackgroundAfterSeconds = serverAutoBgSeconds > 15
            ? serverAutoBgSeconds - 5
            : serverAutoBgSeconds;
        }
      }
    );
  }

  private handleStreamFailure(error: any): void {
    this.stopTimer();
    if (error?.name !== 'AbortError') {
      console.error('Error calling LLM:', error);
      const isTimeout = error?.isNetworkError && this.elapsedTime > 200;
      const errorMsg = isTimeout
        ? "The connection was interrupted (Likely a network timeout). The session is still active; you can try refreshing the page or asking me to 'continue'."
        : (error?.message || "Failed to generate response");
      this.stateService.updateLastMessage("Error: " + errorMsg);
    }
    this.isLoading = false;
    this.ownsActiveForegroundStream = false;
    this.activeStreamingMessageId = null;
    this.pendingDetachOutcome = null;
    if (typeof this.stateService.clearActiveChatController === 'function') {
      this.stateService.clearActiveChatController(this.streamController);
    }
    this.activeJobId = null;
    this.currentStatus = null;
    this.abortController = null;
    this.syncForegroundProgress();
    this.detectViewChanges();
  }

  private promoteForegroundJobToTray(
    jobId: string,
    initialRes?: any,
    wasAutoRecovered: boolean = false,
    wasAutoBackgrounded: boolean = false
  ): void {
    const startedAt = Date.now() - this.elapsedTime * 1000;
    const statusVal: BackgroundJobItem['status'] =
      initialRes?.status === 'completed' || initialRes?.status === 'failed' || initialRes?.status === 'cancelled'
        ? initialRes.status
        : 'running';

    const initialChanges: AiFileChange[] = Array.isArray(initialRes?.fileChanges) ? initialRes.fileChanges : [];
    const jobItem: BackgroundJobItem = {
      jobId,
      sessionId: this.activeSessionId || this.stateService.getSessionId(),
      promptPreview: this.activePromptPreview || 'Background task',
      repo: this.activeRepo || undefined,
      branch: this.activeBranch || undefined,
      startedAt,
      elapsedSeconds: typeof initialRes?.elapsedSeconds === 'number' ? initialRes.elapsedSeconds : this.elapsedTime,
      status: statusVal,
      currentStatus: initialRes?.currentStatus || (statusVal === 'completed' ? 'Completed' : 'Running in background...'),
      fullText: typeof initialRes?.fullText === 'string' ? initialRes.fullText : '',
      error: initialRes?.error || null,
      fileChanges: initialChanges.length > 0 ? initialChanges : undefined,
      insertedToChat: false
    };

    for (const fc of initialChanges) {
      if (!fc || !fc.path) continue;
      const sig = `${jobId}::${fc.repo}::${fc.path}::${fc.timestamp}`;
      if (!ChatComponent.sharedSeenBgFileChanges.has(sig)) {
        ChatComponent.sharedSeenBgFileChanges.add(sig);
        this.stateService.notifyAiFileChanged(fc);
      }
    }

    // Update the placeholder Visulate bubble so the foreground conversation stays coherent
    const targetPlaceholder = (this.activeStreamingMessageId && typeof this.stateService.getMessageById === 'function')
      ? this.stateService.getMessageById(this.activeStreamingMessageId)
      : (() => {
          const history = this.stateService.getChatHistory();
          return history.length > 0 && history[history.length - 1].user === 'Visulate'
            ? history[history.length - 1]
            : null;
        })();
    if (targetPlaceholder) {
      const existingText = (targetPlaceholder.text || '').trim();
      const note = wasAutoRecovered
        ? '*Connection interrupted — task moved to Background Tasks above. You can continue chatting below.*'
        : wasAutoBackgrounded
          ? '*Long-running task automatically moved to Background Tasks above to prevent server timeout — still running in the background while you continue chatting below.*'
          : '*Moved to Background Tasks above — you can continue chatting below while this completes.*';
      const updatedNote = existingText ? `${existingText}\n\n---\n${note}` : note;
      if (this.activeStreamingMessageId && typeof this.stateService.updateMessageById === 'function') {
        this.stateService.updateMessageById(this.activeStreamingMessageId, updatedNote);
      } else {
        this.stateService.updateLastMessage(updatedNote);
      }
    }

    // Advance stream sequence & abort foreground HTTP connection cleanly
    this.foregroundStreamSeq++;
    this.activeStreamingMessageId = null;
    this.pendingDetachOutcome = null;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    // Isolate the foreground chat onto a fresh ADK session so parallel prompts never collide
    this.stateService.clearSessionId();
    this.stateService.getSessionId();

    // Unlock foreground input immediately
    this.isLoading = false;
    this.ownsActiveForegroundStream = false;
    this.activeStreamingMessageId = null;
    this.pendingDetachOutcome = null;
    if (typeof this.stateService.clearActiveChatController === 'function') {
      this.stateService.clearActiveChatController(this.streamController);
    }
    this.activeJobId = null;
    this.isDetachingToBackground = false;
    this.currentStatus = null;
    this.chunkBuffer = '';
    this.stopTimer();
    this.syncForegroundProgress();

    // Register in shared Background Tasks tray
    this.stateService.addBackgroundJob(jobItem);
    if (statusVal === 'running') {
      this.ensureBackgroundPollerRunning();
    } else if (statusVal === 'completed') {
      this.notifyBackgroundJobCompleted(jobItem);
    }

    this.detectViewChanges();
    this.snackBar.open(
      wasAutoRecovered
        ? 'Connection interrupted — task recovered in Background Tasks.'
        : wasAutoBackgrounded
          ? 'Long-running task automatically moved to Background Tasks to avoid timeout.'
          : 'Moved to Background Tasks. You can continue chatting in parallel.',
      'OK',
      { duration: 4000 }
    );
  }

  private finalizeForegroundStream(): void {
    const updateStreamMsg = (text: string) => {
      if (this.activeStreamingMessageId && typeof this.stateService.updateMessageById === 'function') {
        this.stateService.updateMessageById(this.activeStreamingMessageId, text);
      } else {
        this.stateService.updateLastMessage(text);
      }
    };
    const getStreamMsgText = (): string => {
      if (this.activeStreamingMessageId && typeof this.stateService.getMessageById === 'function') {
        const target = this.stateService.getMessageById(this.activeStreamingMessageId);
        if (target) return target.text || '';
      }
      const currentHistory = this.stateService.getChatHistory();
      const lastMsg = currentHistory[currentHistory.length - 1];
      return lastMsg?.text || '';
    };
    const appendStreamFileChange = (change: AiFileChange) => {
      if (this.activeStreamingMessageId && typeof this.stateService.appendFileChangeToMessage === 'function') {
        this.stateService.appendFileChangeToMessage(this.activeStreamingMessageId, change);
      } else {
        this.stateService.appendFileChangeToLastMessage(change);
      }
    };

    // Flush remaining buffer
    if (this.chunkBuffer && this.chunkBuffer.includes('▌AUTO_BACKGROUND:')) {
      const rawJson = this.chunkBuffer.split('▌AUTO_BACKGROUND:').slice(1).join('▌AUTO_BACKGROUND:').trim();
      let parsed: any = {};
      try {
        parsed = JSON.parse(rawJson);
      } catch (_) {}
      const targetJobId = parsed?.jobId || this.activeJobId;
      if (targetJobId) {
        this.promoteForegroundJobToTray(
          targetJobId,
          {
            status: 'running',
            currentStatus: this.currentStatus || 'Running in background...',
            elapsedSeconds: typeof parsed?.elapsedSeconds === 'number' ? parsed.elapsedSeconds : this.elapsedTime
          },
          false,
          true
        );
        return;
      }
    } else if (this.chunkBuffer && this.chunkBuffer.includes('▌FILE_CHANGE:')) {
      const rawJson = this.chunkBuffer.split('▌FILE_CHANGE:').slice(1).join('▌FILE_CHANGE:').trim();
      try {
        const parsed: AiFileChange = JSON.parse(rawJson);
        if (parsed && parsed.path) {
          appendStreamFileChange(parsed);
          this.stateService.notifyAiFileChanged(parsed);
        }
      } catch (_) {}
    } else if (this.chunkBuffer && this.chunkBuffer.includes('▌ERROR:')) {
      const errorMsg = this.chunkBuffer.replace(/▌ERROR:\s*/g, '').trim();
      updateStreamMsg('Error: ' + errorMsg);
    } else if (this.chunkBuffer && !this.chunkBuffer.includes('▌STATUS:')) {
      updateStreamMsg(getStreamMsgText() + this.chunkBuffer);
    }
    this.isLoading = false;
    this.ownsActiveForegroundStream = false;
    if (typeof this.stateService.clearActiveChatController === 'function') {
      this.stateService.clearActiveChatController(this.streamController);
    }
    this.activeJobId = null;
    this.activeStreamingMessageId = null;
    this.pendingDetachOutcome = null;
    this.stopTimer();
    this.currentStatus = null;
    this.chunkBuffer = '';
    this.abortController = null;
    this.syncForegroundProgress();
    this.detectViewChanges();
  }

  moveToBackground(isAuto: boolean = false): void {
    if (!this.ownsActiveForegroundStream && this.isLoading) {
      if (typeof this.stateService.moveActiveChatToBackground === 'function') {
        this.stateService.moveActiveChatToBackground(isAuto);
      }
      return;
    }
    if (!this.activeJobId || this.isDetachingToBackground) {
      return;
    }
    if (typeof this.restService.detachAiJob$ !== 'function') {
      return;
    }
    const jobId = this.activeJobId;
    const streamSeq = this.foregroundStreamSeq;
    const previousStatus = this.currentStatus;
    this.pendingDetachOutcome = null;
    this.isDetachingToBackground = true;
    this.currentStatus = isAuto
      ? 'Automatically moving long-running task to background...'
      : 'Moving task to background...';
    this.syncForegroundProgress();
    this.detectViewChanges();

    this.restService.detachAiJob$(jobId)
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe({
        next: () => {
          if (streamSeq !== this.foregroundStreamSeq || this.isDestroyed) return;
          this.promoteForegroundJobToTray(jobId, {
            status: 'running',
            currentStatus: previousStatus || 'Running in background...'
          }, false, isAuto);
        },
        error: (err) => {
          if (streamSeq !== this.foregroundStreamSeq || this.isDestroyed) return;
          this.isDetachingToBackground = false;
          this.currentStatus = previousStatus;
          const pending = this.pendingDetachOutcome;
          this.pendingDetachOutcome = null;
          if (pending?.type === 'complete') {
            this.finalizeForegroundStream();
            return;
          }
          if (pending?.type === 'error') {
            this.handleStreamFailure(pending.error);
            return;
          }
          this.syncForegroundProgress();
          this.snackBar.open(
            `Could not detach to background: ${err?.error?.error || err?.message || 'Unknown error'}`,
            'Dismiss',
            { duration: 4000 }
          );
          this.detectViewChanges();
        }
      });
  }

  private ensureBackgroundPollerRunning(): void {
    if (this.isDestroyed) return;
    // Enforce a single app-wide poller owner across all mounted ChatComponent instances
    if (ChatComponent.activeBackgroundPollerOwner && ChatComponent.activeBackgroundPollerOwner !== this) {
      if (!ChatComponent.activeBackgroundPollerOwner.isDestroyed) {
        return;
      }
    }
    ChatComponent.activeBackgroundPollerOwner = this;

    if (!this.bgTimerInterval) {
      this.bgTimerInterval = setInterval(() => {
        if (this.isDestroyed) {
          this.stopBackgroundPolling();
          return;
        }
        const jobs = this.stateService.getBackgroundJobs();
        let anyRunning = false;
        for (const job of jobs) {
          if (job.status === 'running') {
            anyRunning = true;
            const elapsed = Math.max(0, Math.floor((Date.now() - job.startedAt) / 1000));
            this.stateService.updateBackgroundJob(job.jobId, { elapsedSeconds: elapsed });
          }
        }
        if (!anyRunning) {
          this.stopBackgroundPolling();
        }
      }, 1000);
    }

    if (!this.pollInterval) {
      const pollAllRunning = () => {
        if (this.isDestroyed) {
          this.stopBackgroundPolling();
          return;
        }
        if (typeof this.restService.getAiJobStatus$ !== 'function') return;
        const runningJobs = this.stateService.getBackgroundJobs().filter(j => j.status === 'running');
        if (runningJobs.length === 0) {
          this.stopBackgroundPolling();
          return;
        }
        for (const job of runningJobs) {
          if (ChatComponent.sharedInFlightJobPolls.has(job.jobId)) continue;
          ChatComponent.sharedInFlightJobPolls.add(job.jobId);
          this.restService.getAiJobStatus$(job.jobId)
            .pipe(takeUntil(this.unsubscribe$))
            .subscribe({
              next: (res) => {
                ChatComponent.sharedInFlightJobPolls.delete(job.jobId);
                this.applyBackgroundJobPollUpdate(job.jobId, res);
              },
              error: (err) => {
                ChatComponent.sharedInFlightJobPolls.delete(job.jobId);
                if (err?.status === 404 || err?.status === 403) {
                  this.stateService.updateBackgroundJob(job.jobId, {
                    status: 'failed',
                    currentStatus: err?.status === 403 ? 'Access denied' : 'Job expired',
                    error: err?.status === 403
                      ? 'Not authorized to access this background job.'
                      : 'Background job is no longer available on the server.'
                  });
                }
              }
            });
        }
      };
      pollAllRunning();
      this.pollInterval = setInterval(pollAllRunning, 2500);
    }
  }

  private applyBackgroundJobPollUpdate(jobId: string, res: any): void {
    if (!res) return;
    const existing = this.stateService.getBackgroundJobs().find(j => j.jobId === jobId);
    if (!existing) return;

    const prevStatus = existing.status;
    const nextStatus: BackgroundJobItem['status'] =
      res.status === 'completed' || res.status === 'failed' || res.status === 'cancelled'
        ? res.status
        : 'running';

    const incomingChanges: AiFileChange[] = Array.isArray(res.fileChanges) ? res.fileChanges : [];
    for (const fc of incomingChanges) {
      if (!fc || !fc.path) continue;
      const sig = `${jobId}::${fc.repo}::${fc.path}::${fc.timestamp}`;
      if (!ChatComponent.sharedSeenBgFileChanges.has(sig)) {
        ChatComponent.sharedSeenBgFileChanges.add(sig);
        this.stateService.notifyAiFileChanged(fc);
      }
    }

    const patch: Partial<BackgroundJobItem> = {
      status: nextStatus,
      currentStatus: res.currentStatus || (nextStatus === 'completed' ? 'Completed' : existing.currentStatus),
      fullText: typeof res.fullText === 'string' && res.fullText.length > 0 ? res.fullText : existing.fullText,
      error: res.error || existing.error,
      fileChanges: incomingChanges.length > 0 ? incomingChanges : existing.fileChanges,
      elapsedSeconds: typeof res.elapsedSeconds === 'number'
        ? Math.floor(res.elapsedSeconds)
        : Math.max(0, Math.floor((Date.now() - existing.startedAt) / 1000))
    };

    this.stateService.updateBackgroundJob(jobId, patch);

    if (prevStatus === 'running' && nextStatus === 'completed') {
      const updated = this.stateService.getBackgroundJobs().find(j => j.jobId === jobId);
      if (updated) {
        this.notifyBackgroundJobCompleted(updated);
      }
    } else if (prevStatus === 'running' && nextStatus === 'failed') {
      this.snackBar.open(
        `Background task failed: ${res.error || 'Unknown error'}`,
        'Dismiss',
        { duration: 6000 }
      );
    }
    this.detectViewChanges();
  }

  private notifyBackgroundJobCompleted(job: BackgroundJobItem): void {
    const shortPrompt = job.promptPreview.length > 48
      ? job.promptPreview.slice(0, 48) + '…'
      : job.promptPreview;
    const ref = this.snackBar.open(
      `Background task completed: "${shortPrompt}"`,
      'Insert in Chat',
      { duration: 8000 }
    );
    ref.onAction()
      .pipe(takeUntil(this.unsubscribe$))
      .subscribe(() => {
        this.insertBackgroundJobResult(job.jobId);
      });
  }

  public insertBackgroundJobResult(jobId: string): void {
    const job = this.stateService.getBackgroundJobs().find(j => j.jobId === jobId);
    if (!job) return;
    const contextMeta = [job.repo, job.branch].filter(Boolean).join(' @ ');
    const header = contextMeta
      ? `> **Background Task Result** (${contextMeta}) — *${job.promptPreview}*\n\n`
      : `> **Background Task Result** — *${job.promptPreview}*\n\n`;
    const body = job.fullText && job.fullText.trim()
      ? job.fullText
      : (job.error ? `Error: ${job.error}` : '*Task completed with no text output.*');
    this.stateService.addMessage({
      user: 'Visulate',
      text: header + body,
      fileChanges: job.fileChanges?.length ? [...job.fileChanges] : undefined
    });
    this.stateService.updateBackgroundJob(jobId, { insertedToChat: true });
    this.detectViewChanges();
    setTimeout(() => this.scrollToBottom(), 50);
  }

  public getFileBasename(path: string): string {
    if (!path) return '';
    const parts = path.split('/');
    return parts[parts.length - 1] || path;
  }

  public openAiFileDiff(change: AiFileChange): void {
    if (!change || !change.path) return;
    if (this.isFullScreen) {
      this.stateService.toggleChatFullScreen();
    }
    const currentUrl = this.router.url || '';
    if (currentUrl.includes('/workbench')) {
      this.stateService.requestOpenAiDiff(change);
      return;
    }
    this.dialog.open(DiffDialogComponent, {
      data: {
        filename: change.repo ? `${change.repo}/${change.path}` : change.path,
        originalContent: change.before || '',
        modifiedContent: change.after || ''
      },
      width: '90vw',
      maxWidth: '1200px',
      panelClass: 'visulate-diff-dialog-panel'
    });
  }

  public openChangedFile(change: AiFileChange): void {
    if (!change || !change.path) return;
    if (this.isFullScreen) {
      this.stateService.toggleChatFullScreen();
    }
    const currentUrl = this.router.url || '';
    if (currentUrl.includes('/workbench')) {
      this.stateService.requestOpenFile(change.repo, change.path);
      return;
    }
    const queryParams: any = { file: change.path };
    if (change.repo) {
      queryParams.projectId = change.repo;
    }
    if (this.currentContext?.endpoint) {
      queryParams.db = this.currentContext.endpoint;
    }
    this.stateService.setLastSelectedFile(change.path, change.repo || undefined);
    this.stateService.setLastWorkbenchQueryParams(queryParams);
    this.router.navigate(['/workbench'], { queryParams });
  }

  public viewBackgroundJobResult(job: BackgroundJobItem): void {
    const content = job.fullText && job.fullText.trim()
      ? job.fullText
      : (job.error ? `Error: ${job.error}` : 'No output recorded yet.');
    this.dialog.open(FileViewerDialogComponent, {
      data: {
        filename: `Background Task: ${job.promptPreview}`,
        content,
        canRemove: false
      },
      maxWidth: '95vw',
      maxHeight: '90vh'
    });
  }

  public cancelBackgroundJob(jobId: string): void {
    if (typeof this.restService.cancelAiJob$ === 'function') {
      this.restService.cancelAiJob$(jobId)
        .pipe(takeUntil(this.unsubscribe$))
        .subscribe({
          next: () => {
            this.stateService.updateBackgroundJob(jobId, {
              status: 'cancelled',
              currentStatus: 'Cancelled'
            });
            this.detectViewChanges();
          },
          error: (err) => {
            this.snackBar.open(
              `Failed to cancel background task: ${err?.error?.error || err?.message || 'Unknown error'}`,
              'Dismiss',
              { duration: 5000 }
            );
            this.ensureBackgroundPollerRunning();
            this.detectViewChanges();
          }
        });
      return;
    }
    this.stateService.updateBackgroundJob(jobId, {
      status: 'cancelled',
      currentStatus: 'Cancelled'
    });
    this.detectViewChanges();
  }

  public dismissBackgroundJob(jobId: string): void {
    this.stateService.removeBackgroundJob(jobId);
    this.detectViewChanges();
  }

  private stopBackgroundPolling(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.bgTimerInterval) {
      clearInterval(this.bgTimerInterval);
      this.bgTimerInterval = null;
    }
    if (ChatComponent.activeBackgroundPollerOwner === this) {
      ChatComponent.activeBackgroundPollerOwner = null;
      ChatComponent.sharedInFlightJobPolls.clear();
    }
  }

  newChat(): void {
    if (this.isLoading) {
      this.cancelGeneration();
    }
    this.stateService.clearChatHistory();
    this.detectViewChanges();
  }

  cancelGeneration(): void {
    if (!this.ownsActiveForegroundStream && this.isLoading) {
      if (typeof this.stateService.cancelActiveChatStream === 'function') {
        this.stateService.cancelActiveChatStream();
      }
      return;
    }
    this.stopTimer();
    this.foregroundStreamSeq++;
    const jobIdToCancel = this.activeJobId;
    this.isDetachingToBackground = false;
    this.activeJobId = null;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (jobIdToCancel && typeof this.restService.cancelAiJob$ === 'function') {
      this.restService.cancelAiJob$(jobIdToCancel).subscribe({ error: () => {} });
    }
    if (this.isLoading) {
      this.stateService.addMessage({ user: 'System', text: 'Generation cancelled by user.' });
    }
    this.isLoading = false;
    this.ownsActiveForegroundStream = false;
    this.activeStreamingMessageId = null;
    this.pendingDetachOutcome = null;
    if (typeof this.stateService.clearActiveChatController === 'function') {
      this.stateService.clearActiveChatController(this.streamController);
    }
    this.currentStatus = null;
    this.chunkBuffer = '';
    this.syncForegroundProgress();
    this.detectViewChanges();
  }

  private scrollToBottom(): void {
    try {
      if (this.messageContainer) {
        this.messageContainer.nativeElement.scrollTop = this.messageContainer.nativeElement.scrollHeight;
      }
    } catch (err) {
      console.error('Scroll to bottom failed:', err);
    }
  }



  toggleFullScreen(): void {
    const currentlyFullScreen = typeof this.stateService.getIsChatFullScreen === 'function'
      ? this.stateService.getIsChatFullScreen()
      : this.isFullScreen;
    if (!currentlyFullScreen) {
      ChatComponent.pendingFullScreenOwner = this;
    }
    this.stateService.toggleChatFullScreen();
  }

  downloadMessages(): void {
    const history = this.stateService.getChatHistory();
    const text = history.map(m => `${m.user}: ${m.text}`).join('\n\n');
    const element = document.createElement('a');
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    element.href = url;
    element.download = `chat_history.txt`;
    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
  }

  getCredentialState(): 'none' | 'partial' | 'matched' {
    const tokens = this.stateService.getAllAuthTokens();
    const saved = sessionStorage.getItem('visulate-credentials');
    let credentials: any = {};
    if (saved) {
      try { credentials = JSON.parse(saved); } catch (e) {}
    }

    const currentEndpoint = this.currentContext?.endpoint;
    
    // Check for matched (active token OR saved credentials for current endpoint)
    const hasToken = currentEndpoint && tokens[currentEndpoint];
    const hasSaved = currentEndpoint && credentials[currentEndpoint];
    
    if (hasToken || hasSaved) {
      return 'matched';
    }
    
    // Check for partial (tokens or saved credentials for OTHER endpoints)
    const hasOtherTokens = Object.keys(tokens).length > 0;
    const hasOtherSaved = Object.keys(credentials).length > 0;
    
    if (hasOtherTokens || hasOtherSaved) {
      return 'partial';
    }
    
    return 'none';
  }

  getCredentialColor(): string | null {
    const state = this.getCredentialState();
    if (state === 'matched') return 'warn'; // Amber/Orange
    if (state === 'partial') return 'primary'; // Blue
    return null; // Grey
  }

  getCredentialTooltip(): string {
    const state = this.getCredentialState();
    if (state === 'matched') return `Credentials active for ${this.currentContext?.endpoint}`;
    if (state === 'partial') return 'Credentials saved for other databases';
    return 'Connect to Database';
  }

  onFileSelected(event: any): void {
    const files: FileList = event.target.files;
    if (!files || files.length === 0) return;

    let currentCount = this.stateService.getUploadedFiles().length;
    const MAX_FILES = environment.maxFiles || 10;

    for (let i = 0; i < files.length; i++) {
      if (currentCount >= MAX_FILES) {
        this.snackBar.open(`Maximum of ${MAX_FILES} files can be attached at a time.`, 'Close', { duration: 5000 });
        break;
      }
      this.validateAndUploadFile(files[i], MAX_FILES);
      currentCount++;
    }
    // Reset file input value so the same file can be uploaded again if removed
    event.target.value = '';
  }

  removeFile(name: string): void {
    this.stateService.removeUploadedFile(name);
  }

  viewFileContent(file: { name: string; content: string }, canRemove = false): void {
    this.dialog.open(FileViewerDialogComponent, {
      data: {
        filename: file.name,
        content: file.content,
        canRemove
      },
      maxWidth: '95vw',
      maxHeight: '90vh'
    });
  }

  private validateAndUploadFile(file: File, maxFiles = environment.maxFiles || 10): void {
    // 1. Check size limit: 100KB (102400 bytes)
    const MAX_SIZE = 100 * 1024;
    if (file.size > MAX_SIZE) {
      this.snackBar.open(`File "${file.name}" exceeds the 100KB limit (${Math.round(file.size / 1024)}KB).`, 'Close', { duration: 5000 });
      return;
    }

    // 2. Check total files count (limit to maxFiles)
    if (this.stateService.getUploadedFiles().length >= maxFiles) {
      this.snackBar.open(`Maximum of ${maxFiles} files can be attached at a time.`, 'Close', { duration: 5000 });
      return;
    }

    // 3. Whitelist check
    const whitelist = ['.txt', '.sql', '.py', '.java', '.js', '.ts', '.html', '.css', '.json', '.yaml', '.yml', '.sh', '.bash', '.pls', '.plb', '.c', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.php', '.rb', '.md', '.xml', '.hbs', '.handlebars'];
    const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
    if (!whitelist.includes(ext)) {
      this.snackBar.open(`File "${file.name}" has an unsupported extension (${ext}). Only source code/text files are allowed.`, 'Close', { duration: 5000 });
      return;
    }

    // 4. Binary check (null bytes and control character ratio check)
    const reader = new FileReader();
    reader.onload = (e: any) => {
      const buffer = e.target.result as ArrayBuffer;
      const arr = new Uint8Array(buffer);
      let hasNullByte = false;
      let controlCount = 0;

      for (let i = 0; i < arr.length; i++) {
        const charCode = arr[i];
        if (charCode === 0) {
          hasNullByte = true;
          break;
        }
        // ASCII control chars below 32, except TAB (9), LF (10), CR (13)
        if (charCode < 32 && charCode !== 9 && charCode !== 10 && charCode !== 13) {
          controlCount++;
        }
      }

      if (hasNullByte) {
        this.snackBar.open(`File "${file.name}" appears to be binary and is not supported.`, 'Close', { duration: 5000 });
        return;
      }

      const controlRatio = arr.length > 0 ? controlCount / arr.length : 0;
      if (controlRatio > 0.02) {
        this.snackBar.open(`File "${file.name}" contains too many binary/control characters and is not supported.`, 'Close', { duration: 5000 });
        return;
      }

      // If validation succeeds, read as text and add to state
      const textReader = new FileReader();
      textReader.onload = (evt: any) => {
        const content = evt.target.result as string;
        this.stateService.addUploadedFile({
          name: file.name,
          content: content,
          size: file.size
        });
      };
      textReader.readAsText(file);
    };
    reader.readAsArrayBuffer(file);
  }
}
