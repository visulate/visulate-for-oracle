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

import { ChangeDetectorRef, Component, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { RestService } from '../../services/rest.service';

export interface ModernizationProgramSummary {
  programRepo: string;
  slug: string;
  title: string;
  projectType: string;
  sourceDb: string;
  sourceSchemas: string[];
  targetDb: string;
  sourceDialect: string;
  targetDialect: string;
  sourceRepos: string[];
  programBranch: string;
  checkedOutBranch: string;
  branchMismatch: boolean;
  phase: 'requirements' | 'design' | 'implementation';
  workPackageCount: number;
  updatedAt?: string;
}

export interface ModernizationProjectFile {
  name: string;
  relPath: string;
  projectRelPath: string;
  size: number;
  mtime: string;
}

export interface ModernizationWorkPackage {
  id: string;
  title: string;
  summary?: string;
  designDoc?: string;
  specPath?: string;
  targetRepo?: string;
  branch?: string;
  status: 'pending' | 'in_progress' | 'review' | 'done';
  scope?: string[];
  dependsOn?: string[];
}

export interface ModernizationProgramDetail {
  programRepo: string;
  slug: string;
  relRoot: string;
  checkedOutBranch: string;
  branchMismatch: boolean;
  manifest: any;
  files: ModernizationProjectFile[];
  artifacts: ModernizationProjectFile[];
  designFiles: ModernizationProjectFile[];
}

@Component({
  selector: 'app-modernization-program',
  templateUrl: './modernization-program.component.html',
  styleUrls: ['./modernization-program.component.css'],
  standalone: false
})
export class ModernizationProgramComponent implements OnInit, OnChanges, OnDestroy {
  private destroy$ = new Subject<void>();
  @Input() selectedDb: string = '';
  @Input() selectedRepo: string = '';
  @Input() memoryRepoName: string = 'visulate-memory';
  @Input() associations: Array<{ db: string; repo: string; role: string }> = [];
  @Input() localRepos: string[] = [];
  @Input() databaseConnections: Array<{ endpoint: string; description: string; dbType?: string }> = [];
  @Input() initialSchema: string = '';

  @Output() openDocument = new EventEmitter<{ repo: string; path: string; mdMode?: 'edit' | 'preview' }>();
  @Output() askAgent = new EventEmitter<string>();
  @Output() branchChanged = new EventEmitter<{ repo: string; branch: string }>();
  @Output() projectChanged = new EventEmitter<{ repo: string; slug: string }>();

  public programs: ModernizationProgramSummary[] = [];
  public selectedProgramKey: string = '';
  public activeProgram: ModernizationProgramDetail | null = null;
  public isLoading: boolean = false;
  public isBusyAction: boolean = false;

  public showNewForm: boolean = false;
  public newTitle: string = '';
  public newProjectType: string = 'modernization';
  public newSourceDb: string = '';
  public newSourceSchemas: string = '';
  public newTargetDb: string = '';
  public newTargetDialect: string = 'postgres';
  public newProgramRepo: string = '';
  public newProgramBranch: string = '';
  public newCreateBranch: boolean = true;
  public newTargetStack: string = '';
  public newDowntimeNotes: string = '';
  public newSourceReposMap: { [repo: string]: boolean } = {};

  public codeRepos: string[] = [];

  public readonly projectTypes = [
    { id: 'modernization', label: 'Modernization (DB + App Rewrite / Refactor)' },
    { id: 'db-migration', label: 'Cross-Engine Database Migration' },
    { id: 'cloud-lift-shift', label: 'Cloud Lift-and-Shift Migration' },
    { id: 'refactoring', label: 'Subsystem Extraction / System Merge' }
  ];

  public readonly targetDialects = [
    { id: 'postgres', label: 'PostgreSQL' },
    { id: 'oracle', label: 'Oracle (Cloud Lift-and-Shift / Upgrade)' }
  ];

  public readonly wpStatuses = [
    { id: 'pending', label: 'Pending' },
    { id: 'in_progress', label: 'In Progress' },
    { id: 'review', label: 'In Review' },
    { id: 'done', label: 'Done' }
  ];

  constructor(
    private restService: RestService,
    private snackBar: MatSnackBar,
    private cdRef: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.rebuildCodeRepos();
    this.prefillNewFormDefaults();
    this.loadPrograms();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['localRepos'] || changes['memoryRepoName']) {
      this.rebuildCodeRepos();
    }
    if (
      changes['selectedDb'] ||
      changes['selectedRepo'] ||
      changes['initialSchema'] ||
      changes['associations'] ||
      changes['databaseConnections']
    ) {
      this.prefillNewFormDefaults();
    }
  }

  private rebuildCodeRepos(): void {
    const filtered = (this.localRepos || []).filter(r => r && r !== this.memoryRepoName);
    this.codeRepos = filtered.length > 0 ? filtered : (this.localRepos || []);
    if (!this.newProgramRepo && this.codeRepos.length > 0) {
      this.newProgramRepo = (this.selectedRepo && this.selectedRepo !== this.memoryRepoName)
        ? this.selectedRepo
        : this.codeRepos[0];
    }
  }

  private prefillNewFormDefaults(): void {
    if (!this.newSourceDb && this.selectedDb) {
      this.newSourceDb = this.selectedDb;
    }
    if (!this.newSourceSchemas && this.initialSchema) {
      this.newSourceSchemas = this.initialSchema.toUpperCase();
    }
    if (!this.newTitle && this.initialSchema) {
      this.newTitle = `${this.initialSchema} Migration`;
      this.suggestBranchFromTitle();
    }
    if (this.selectedRepo && this.selectedRepo !== this.memoryRepoName) {
      if (!this.newProgramRepo) {
        this.newProgramRepo = this.selectedRepo;
      }
      if (Object.keys(this.newSourceReposMap).length === 0) {
        this.newSourceReposMap[this.selectedRepo] = true;
      }
    }
    if (!this.newTargetDb && this.databaseConnections?.length) {
      const pg = this.databaseConnections.find(d => d.dbType === 'postgres');
      if (pg) {
        this.newTargetDb = pg.endpoint;
      }
    }
  }

  public suggestBranchFromTitle(): void {
    const slug = (this.newTitle || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '');
    if (slug) {
      this.newProgramBranch = `migration/${slug}`;
    }
  }

  public onProjectTypeChange(): void {
    if (this.newProjectType === 'cloud-lift-shift') {
      this.newTargetDialect = 'oracle';
    } else if (this.newTargetDialect === 'oracle') {
      this.newTargetDialect = 'postgres';
    }
  }

  public loadPrograms(selectKey?: string): void {
    if (typeof this.restService.listModernizationPrograms$ !== 'function') return;
    this.isLoading = true;
    this.restService.listModernizationPrograms$().pipe(takeUntil(this.destroy$)).subscribe({
      next: (res) => {
        this.isLoading = false;
        this.programs = res?.programs || [];
        if (selectKey && this.programs.some(p => this.programKey(p) === selectKey)) {
          this.selectedProgramKey = selectKey;
          this.loadSelectedProgram();
        } else if (this.selectedProgramKey && this.programs.some(p => this.programKey(p) === this.selectedProgramKey)) {
          this.loadSelectedProgram();
        } else if (this.programs.length > 0) {
          this.selectedProgramKey = this.programKey(this.programs[0]);
          this.loadSelectedProgram();
        } else {
          this.selectedProgramKey = '';
          this.activeProgram = null;
          this.showNewForm = true;
        }
        this.cdRef.markForCheck();
      },
      error: (err) => {
        this.isLoading = false;
        this.snackBar.open(`Failed to load migration projects: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public programKey(p: { programRepo: string; slug: string }): string {
    return `${p.programRepo}::${p.slug}`;
  }

  public loadSelectedProgram(): void {
    if (!this.selectedProgramKey) {
      this.activeProgram = null;
      return;
    }
    const requestedKey = this.selectedProgramKey;
    const [repo, slug] = requestedKey.split('::');
    if (!repo || !slug) return;
    this.isLoading = true;
    this.restService.getModernizationProgram$(repo, slug).pipe(takeUntil(this.destroy$)).subscribe({
      next: (detail) => {
        if (requestedKey !== this.selectedProgramKey) return;
        this.isLoading = false;
        this.activeProgram = detail;
        this.cdRef.markForCheck();
      },
      error: (err) => {
        if (requestedKey !== this.selectedProgramKey) return;
        this.isLoading = false;
        this.snackBar.open(`Failed to load project: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public createProgram(): void {
    const cleanTitle = (this.newTitle || '').trim();
    if (!this.newProgramRepo || !cleanTitle) {
      this.snackBar.open('Select a Program Git Repo and enter a project title.', 'Dismiss', { duration: 4000 });
      return;
    }
    const selectedSourceRepos = Object.keys(this.newSourceReposMap).filter(r => this.newSourceReposMap[r]);
    const schemas = (this.newSourceSchemas || '')
      .split(',')
      .map(s => s.trim().toUpperCase())
      .filter(Boolean);

    this.isBusyAction = true;
    this.restService.createModernizationProgram$({
      programRepo: this.newProgramRepo,
      title: cleanTitle,
      projectType: this.newProjectType,
      sourceDb: this.newSourceDb,
      sourceSchemas: schemas,
      targetDb: this.newTargetDb,
      sourceDialect: 'oracle',
      targetDialect: this.newTargetDialect,
      sourceRepos: selectedSourceRepos,
      programBranch: (this.newProgramBranch || '').trim(),
      createBranch: this.newCreateBranch,
      targetStack: (this.newTargetStack || '').trim(),
      downtimeNotes: (this.newDowntimeNotes || '').trim()
    }).pipe(takeUntil(this.destroy$)).subscribe({
      next: (created) => {
        this.isBusyAction = false;
        this.showNewForm = false;
        this.activeProgram = created;
        const key = this.programKey(created);
        this.selectedProgramKey = key;
        this.snackBar.open(`Created project '${created.manifest.title}' in ${created.programRepo}`, 'Dismiss', { duration: 4000 });
        if (this.newCreateBranch && created.checkedOutBranch) {
          this.branchChanged.emit({ repo: created.programRepo, branch: created.checkedOutBranch });
        }
        this.projectChanged.emit({ repo: created.programRepo, slug: created.slug });
        this.loadPrograms(key);
      },
      error: (err) => {
        this.isBusyAction = false;
        this.snackBar.open(`Could not create project: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public deleteActiveProgram(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug, manifest } = this.activeProgram;
    if (!confirm(`Delete project '${manifest.title}' (${programRepo}/docs/projects/${slug})?`)) {
      return;
    }
    this.isBusyAction = true;
    this.restService.deleteModernizationProgram$(programRepo, slug).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.isBusyAction = false;
        this.snackBar.open(`Deleted project '${manifest.title}'`, 'Dismiss', { duration: 3500 });
        this.selectedProgramKey = '';
        this.activeProgram = null;
        this.projectChanged.emit({ repo: programRepo, slug });
        this.loadPrograms();
      },
      error: (err) => {
        this.isBusyAction = false;
        this.snackBar.open(`Delete failed: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public checkoutProgramBranch(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.isBusyAction = true;
    this.restService.checkoutModernizationBranch$(programRepo, slug).pipe(takeUntil(this.destroy$)).subscribe({
      next: (updated) => {
        this.isBusyAction = false;
        this.activeProgram = updated;
        this.snackBar.open(`Switched '${programRepo}' to branch '${updated.checkedOutBranch}'`, 'Dismiss', { duration: 3500 });
        this.branchChanged.emit({ repo: programRepo, branch: updated.checkedOutBranch });
        this.cdRef.markForCheck();
      },
      error: (err) => {
        this.isBusyAction = false;
        this.snackBar.open(`Branch checkout failed: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public triggerGateAction(gate: 'requirements' | 'design', action: 'approve' | 'reopen'): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.isBusyAction = true;
    this.restService.updateModernizationProgram$(programRepo, slug, {
      gateAction: { gate, action }
    }).pipe(takeUntil(this.destroy$)).subscribe({
      next: (updated) => {
        this.isBusyAction = false;
        this.activeProgram = updated;
        const msg = action === 'approve'
          ? `${gate === 'requirements' ? 'Requirements (SOW)' : 'Technical Design & Plan'} approved (uncommitted in Git — commit & push when ready).`
          : `${gate === 'requirements' ? 'Requirements (SOW)' : 'Technical Design & Plan'} reopened for edits.`;
        this.snackBar.open(msg, 'Dismiss', { duration: 4500 });
        this.projectChanged.emit({ repo: programRepo, slug });
        this.loadPrograms(this.selectedProgramKey);
      },
      error: (err) => {
        this.isBusyAction = false;
        this.snackBar.open(`Gate update failed: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public onWorkPackageStatusChange(wp: ModernizationWorkPackage, newStatus: string): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.restService.updateModernizationProgram$(programRepo, slug, {
      workPackageUpdate: { id: wp.id, status: newStatus }
    }).pipe(takeUntil(this.destroy$)).subscribe({
      next: (updated) => {
        this.activeProgram = updated;
        this.cdRef.markForCheck();
      },
      error: (err) => {
        this.snackBar.open(`Status update failed: ${err.error?.error || err.message}`, 'Dismiss', { duration: 4000 });
      }
    });
  }

  public checkoutWorkPackageBranch(wp: ModernizationWorkPackage): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.isBusyAction = true;
    this.restService.checkoutWorkPackageBranch$(programRepo, slug, wp.id).pipe(takeUntil(this.destroy$)).subscribe({
      next: (res) => {
        this.isBusyAction = false;
        this.snackBar.open(
          `${res.created ? 'Created and checked out' : 'Switched to'} branch '${res.branch}' in '${res.targetRepo}'`,
          'Dismiss',
          { duration: 4000 }
        );
        this.branchChanged.emit({ repo: res.targetRepo, branch: res.branch });
        this.cdRef.markForCheck();
      },
      error: (err) => {
        this.isBusyAction = false;
        this.snackBar.open(`Branch checkout failed: ${err.error?.error || err.message}`, 'Dismiss', { duration: 5000 });
        this.cdRef.markForCheck();
      }
    });
  }

  public openProjectFile(relPath: string, mdMode?: 'edit' | 'preview'): void {
    if (!this.activeProgram || !relPath) return;
    const isMd = relPath.toLowerCase().endsWith('.md');
    this.openDocument.emit({
      repo: this.activeProgram.programRepo,
      path: relPath,
      mdMode: mdMode || (isMd ? 'preview' : 'edit')
    });
  }

  public refineDocumentInChat(relPath: string): void {
    if (!this.activeProgram || !relPath) return;
    const { programRepo, slug } = this.activeProgram;
    this.askAgent.emit(
      `Load migration project '${slug}' in repository '${programRepo}' and read '${relPath}'. ` +
      `Please review the current contents (preserving my direct edits) and ask me what changes or additions I would like to make.`
    );
  }

  public reviewProjectBranch(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug, checkedOutBranch } = this.activeProgram;
    this.askAgent.emit(
      `Using the Design & Code Review Agent, perform a senior architect review of all changes on branch ` +
      `'${checkedOutBranch || 'HEAD'}' in repository '${programRepo}' (focusing on project '${slug}' design documents, ` +
      `SQL/migrations, and code). Summarize the changes, flag inconsistencies across the SOW, TDDs, Data Migration Plan, ` +
      `Implementation Plan, and code, identify unused or redundant files and security vulnerabilities, and recommend concrete fixes.`
    );
  }

  public runDiscoveryAndDraftSow(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug, manifest } = this.activeProgram;
    const schemas = (manifest.sourceSchemas || []).join(', ') || 'all user schemas';
    const repos = (manifest.sourceRepos || []).join(', ') || 'none specified';
    this.askAgent.emit(
      `Using the Migration & Project Agent, run Phase 1 Discovery for project '${slug}' in repository '${programRepo}' ` +
      `(projectType: ${manifest.projectType}, sourceDb: ${manifest.sourceDb}, schemas: ${schemas}, ` +
      `sourceDialect: ${manifest.sourceDialect}, targetDialect: ${manifest.targetDialect}, linked legacy repos: ${repos}). ` +
      `1) Load program.json via load_migration_project and fetch the canonical Markdown template via get_requirements_template, ` +
      `2) run deterministic DB assessment (including data volumes & missing comments count), ` +
      `3) scan all linked codebases and inspect key legacy files, 4) let me know if batched Table Comment Generation or README Generation is recommended (seeking my approval first given the 5-minute timeout), ` +
      `and 5) draft/update 01-requirements-sow.md in clean Markdown following the Requirements Specification template ` +
      `(Overview, Requirements with Functional/Use Cases/Feature Description/UI/Performance subsections, Design with Data Model/Code/UI subsections referencing any existing TDDs under ./02-designs/ and baselines under ./03-artifacts/, and Test Plans).`
    );
  }

  public triggerBatchedComments(): void {
    if (!this.activeProgram) return;
    const { manifest } = this.activeProgram;
    const schema = (manifest.sourceSchemas || [])[0] || '';
    this.askAgent.emit(
      `I approve running batched table/column comment generation for database '${manifest.sourceDb}'` +
      `${schema ? ` schema '${schema}'` : ''} to enrich discovery for migration project '${manifest.title}'. ` +
      `Please process in a safe batch within the 5-minute request timeout and report RESUME_OFFSET if more tables remain.`
    );
  }

  public triggerRepoReadmes(): void {
    if (!this.activeProgram) return;
    const { manifest } = this.activeProgram;
    const targetRepo = (manifest.sourceRepos || [])[0] || manifest.programRepo;
    this.askAgent.emit(
      `I approve generating/updating README documentation for repository '${targetRepo}' to enrich discovery ` +
      `for migration project '${manifest.title}'. Note the 5-minute request timeout — if the repository is large, ` +
      `start with key top-level source directories and tell me which subdirectories remain.`
    );
  }

  public draftTechnicalDesignsAndPlan(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.askAgent.emit(
      `Using the Migration & Project Agent, execute Phase 2 for project '${slug}' in repository '${programRepo}': ` +
      `1) Load program.json and read the approved 01-requirements-sow.md (including any edits I made) plus deterministic artifacts in 03-artifacts/, ` +
      `2) author modular Technical Design Document(s) under 02-designs/, ` +
      `3) write a dedicated Data Migration & Cutover Plan (02-designs/data-migration-plan.md) accounting for measured data volumes, LOBs, and downtime/RPO/RTO requirements, ` +
      `4) write a self-contained, AI-executable Implementation Plan (02-designs/implementation-plan.md) with enough context for both Visulate agents and external coding platforms, ` +
      `5) update the Design (Data Model, Code, User Interface) and Test Plans subsections of 01-requirements-sow.md with summaries and clickable relative Markdown links to each generated TDD and plan (preserving my edits in Overview and Requirements), ` +
      `6) create/update 04-install-guide.md via get_install_guide_template and write_project_document(register_as="install_guide") for a technical operator who may be new to the target deployment stack, ` +
      `and 7) register structured workPackages in program.json via upsert_work_packages.`
    );
  }

  public updateInstallGuide(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug, manifest } = this.activeProgram;
    this.askAgent.emit(
      `Using the Migration & Project Agent, create or update the Environment Setup & Installation Guide (04-install-guide.md) ` +
      `for project '${slug}' in repository '${programRepo}' (${manifest.sourceDialect || 'oracle'} -> ${manifest.targetDialect || 'postgres'}). ` +
      `1) Call load_migration_project and get_install_guide_template, ` +
      `2) read any existing 04-install-guide.md (preserving my direct edits), TDDs in 02-designs/, and actual deployment/build/migration/config files developed in the repository, ` +
      `3) write a thorough, plain-English install & environment setup guide via write_project_document(register_as="install_guide") written for a technical user who may be using the target environment for the first time ` +
      `(e.g., an Oracle DBA administering PostgreSQL for the first time or a sysadmin migrating off a legacy stack) — including a Legacy-to-Target concept translation table, prerequisites & install steps, target DB provisioning/roles/config, environment variables (placeholders only, never real secrets), schema & data migration steps, startup/operations, verification smoke tests, backups, and troubleshooting.`
    );
  }

  public addSubsystemDesignDoc(): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.askAgent.emit(
      `Load project '${slug}' in repository '${programRepo}' and read 01-requirements-sow.md and existing files in 02-designs/. ` +
      `Ask me which bounded context, microservice, or subsystem needs an additional Technical Design Document, then author and register it in program.json.`
    );
  }

  public implementWorkPackage(wp: ModernizationWorkPackage): void {
    if (!this.activeProgram) return;
    const { programRepo, slug } = this.activeProgram;
    this.askAgent.emit(
      `Using the Migration & Project Agent, execute Phase 3 for Work Package '${wp.id}' (${wp.title}) ` +
      `from project '${slug}' in repository '${programRepo}'. ` +
      `Read the approved TDD (${wp.designDoc || '02-designs/'}), Data Migration Plan, and Implementation Plan (${wp.specPath || '02-designs/implementation-plan.md'}), ` +
      `use deterministic DDL/SQL transpilation tools for database objects, write complete code and migration files to repository '${wp.targetRepo || programRepo}' ` +
      `(expected branch: '${wp.branch || 'feat/' + wp.id}'), update 04-install-guide.md with any new prerequisites, dependencies, DB config, environment variables, migration commands, or smoke tests introduced by this work package, ` +
      `and mark '${wp.id}' as 'review' in program.json when ready.`
    );
  }

  public copyPortableWorkPackagePrompt(wp: ModernizationWorkPackage): void {
    if (!this.activeProgram) return;
    const { programRepo, slug, manifest } = this.activeProgram;
    const planFile = wp.specPath || manifest?.gates?.design?.planPath || `docs/projects/${slug}/02-designs/implementation-plan.md`;
    const designFile = wp.designDoc || `docs/projects/${slug}/02-designs/`;
    const dataPlan = manifest?.gates?.design?.dataMigrationPlanPath || `docs/projects/${slug}/02-designs/data-migration-plan.md`;
    const prompt = [
      `# Work Package Execution Brief: ${wp.id} — ${wp.title}`,
      ``,
      `- **Program Repository**: \`${programRepo}\` (branch: \`${this.activeProgram.checkedOutBranch || manifest.programBranch || 'main'}\`)`,
      `- **Target Repository**: \`${wp.targetRepo || programRepo}\` (feature branch: \`${wp.branch || 'feat/' + wp.id}\`)`,
      `- **Migration Path**: \`${manifest.sourceDialect || 'oracle'} -> ${manifest.targetDialect || 'postgres'}\` (${manifest.projectType})`,
      `- **Source Context**: DB \`${manifest.sourceDb}\`, Schemas: \`${(manifest.sourceSchemas || []).join(', ')}\`, Legacy Repos: \`${(manifest.sourceRepos || []).join(', ')}\``,
      ``,
      `## Required Reading (Self-Contained Context in Git)`,
      `1. Approved SOW: \`${manifest?.gates?.requirements?.docPath || `docs/projects/${slug}/01-requirements-sow.md`}\``,
      `2. Technical Design: \`${designFile}\``,
      `3. Data Migration Plan: \`${dataPlan}\``,
      `4. Implementation Plan / Spec: \`${planFile}\` (section \`${wp.id}\`)`,
      `5. Environment Setup & Install Guide: \`${manifest?.installGuidePath || `docs/projects/${slug}/04-install-guide.md`}\``,
      ``,
      `## Instructions`,
      `Implement work package \`${wp.id}\` completely on branch \`${wp.branch || 'feat/' + wp.id}\` according to the design and acceptance criteria in \`${planFile}\`.`,
      `Update \`${manifest?.installGuidePath || `docs/projects/${slug}/04-install-guide.md`}\` with any new environment setup, configuration, dependency, migration, or verification steps (written clearly for a technical operator new to the target stack).`,
      `Run all verification tests specified in the plan and leave clean changes ready for PR review.`
    ].join('\n');

    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(prompt).then(
        () => this.snackBar.open(`Copied portable AI brief for ${wp.id} to clipboard`, 'Dismiss', { duration: 3500 }),
        () => this.snackBar.open('Could not write to clipboard', 'Dismiss', { duration: 3000 })
      );
    } else {
      this.snackBar.open('Clipboard API unavailable in this browser context', 'Dismiss', { duration: 3000 });
    }
  }

  public get installGuideFilePath(): string {
    if (!this.activeProgram) return '';
    const configured = this.activeProgram.manifest?.installGuidePath;
    const match = (this.activeProgram.files || []).find(
      f => (configured && f.relPath === configured) || f.projectRelPath === '04-install-guide.md'
    );
    return match ? match.relPath : '';
  }

  public get requirementsStatus(): string {
    return this.activeProgram?.manifest?.gates?.requirements?.status || 'draft';
  }

  public get designStatus(): string {
    return this.activeProgram?.manifest?.gates?.design?.status || 'locked';
  }

  private readonly emptyWorkPackages: ModernizationWorkPackage[] = [];

  public get workPackages(): ModernizationWorkPackage[] {
    return this.activeProgram?.manifest?.workPackages || this.emptyWorkPackages;
  }

  public trackByProgramKey(_i: number, p: ModernizationProgramSummary): string {
    return `${p.programRepo}::${p.slug}`;
  }

  public trackByFilePath(_i: number, f: ModernizationProjectFile): string {
    return f.relPath;
  }

  public trackByWpId(_i: number, wp: ModernizationWorkPackage): string {
    return wp.id;
  }

  public trackByRepoName(_i: number, name: string): string {
    return name;
  }
}
