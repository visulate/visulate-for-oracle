import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatSnackBar } from '@angular/material/snack-bar';
import { of } from 'rxjs';
import { ModernizationProgramComponent } from './modernization-program.component';
import { RestService } from '../../services/rest.service';

describe('ModernizationProgramComponent', () => {
  let component: ModernizationProgramComponent;
  let fixture: ComponentFixture<ModernizationProgramComponent>;
  let mockRest: jasmine.SpyObj<any>;
  let mockSnackBar: jasmine.SpyObj<MatSnackBar>;

  const sampleDetail = {
    programRepo: 'rental-modern',
    slug: 'rntmgr2-mod',
    relRoot: 'docs/projects/rntmgr2-mod',
    checkedOutBranch: 'migration/rntmgr2-mod',
    branchMismatch: false,
    manifest: {
      slug: 'rntmgr2-mod',
      title: 'RNTMGR2 Modernization',
      projectType: 'modernization',
      sourceDb: 'pdb22',
      sourceSchemas: ['RNTMGR2'],
      targetDb: 'cmbs-postgres',
      sourceDialect: 'oracle',
      targetDialect: 'postgres',
      sourceRepos: ['rental-php'],
      programRepo: 'rental-modern',
      programBranch: 'migration/rntmgr2-mod',
      phase: 'requirements',
      gates: {
        requirements: { status: 'draft', docPath: 'docs/projects/rntmgr2-mod/01-requirements-sow.md' },
        design: { status: 'locked', planPath: 'docs/projects/rntmgr2-mod/02-designs/implementation-plan.md', docs: [] }
      },
      workPackages: [
        {
          id: 'wp-01',
          title: 'Core Schema DDL',
          targetRepo: 'rental-modern',
          branch: 'feat/wp-01-schema',
          status: 'pending',
          specPath: 'docs/projects/rntmgr2-mod/02-designs/implementation-plan.md'
        }
      ]
    },
    files: [
      {
        name: '01-requirements-sow.md',
        relPath: 'docs/projects/rntmgr2-mod/01-requirements-sow.md',
        projectRelPath: '01-requirements-sow.md',
        size: 1024,
        mtime: ''
      }
    ],
    artifacts: [],
    designFiles: []
  };

  beforeEach(async () => {
    mockRest = jasmine.createSpyObj('RestService', [
      'listModernizationPrograms$',
      'getModernizationProgram$',
      'createModernizationProgram$',
      'updateModernizationProgram$',
      'deleteModernizationProgram$',
      'checkoutModernizationBranch$',
      'checkoutWorkPackageBranch$'
    ]);
    mockSnackBar = jasmine.createSpyObj('MatSnackBar', ['open']);

    mockRest.listModernizationPrograms$.and.returnValue(of({
      programs: [{
        programRepo: 'rental-modern',
        slug: 'rntmgr2-mod',
        title: 'RNTMGR2 Modernization',
        projectType: 'modernization',
        sourceDb: 'pdb22',
        sourceSchemas: ['RNTMGR2'],
        targetDb: 'cmbs-postgres',
        sourceDialect: 'oracle',
        targetDialect: 'postgres',
        sourceRepos: ['rental-php'],
        programBranch: 'migration/rntmgr2-mod',
        checkedOutBranch: 'migration/rntmgr2-mod',
        branchMismatch: false,
        phase: 'requirements',
        workPackageCount: 1
      }]
    }));
    mockRest.getModernizationProgram$.and.returnValue(of(sampleDetail));
    mockRest.updateModernizationProgram$.and.returnValue(of({
      ...sampleDetail,
      manifest: {
        ...sampleDetail.manifest,
        phase: 'design',
        gates: {
          requirements: { status: 'approved', docPath: 'docs/projects/rntmgr2-mod/01-requirements-sow.md' },
          design: { status: 'draft', planPath: 'docs/projects/rntmgr2-mod/02-designs/implementation-plan.md', docs: [] }
        }
      }
    }));

    await TestBed.configureTestingModule({
      declarations: [ModernizationProgramComponent],
      imports: [
        FormsModule,
        NoopAnimationsModule,
        MatButtonModule,
        MatIconModule,
        MatCheckboxModule,
        MatTooltipModule,
        MatProgressBarModule
      ],
      providers: [
        { provide: RestService, useValue: mockRest },
        { provide: MatSnackBar, useValue: mockSnackBar }
      ]
    }).compileComponents();

    fixture = TestBed.createComponent(ModernizationProgramComponent);
    component = fixture.componentInstance;
    component.selectedDb = 'pdb22';
    component.selectedRepo = 'rental-modern';
    component.localRepos = ['visulate-memory', 'rental-modern', 'rental-php'];
    fixture.detectChanges();
  });

  it('should load existing Git-backed modernization projects and select the first one', () => {
    expect(component.programs.length).toBe(1);
    expect(component.activeProgram?.slug).toBe('rntmgr2-mod');
    expect(component.requirementsStatus).toBe('draft');
    expect(component.designStatus).toBe('locked');
  });

  it('should approve the Requirements gate and emit openDocument and askAgent events', () => {
    spyOn(component.openDocument, 'emit');
    spyOn(component.askAgent, 'emit');

    component.openProjectFile('docs/projects/rntmgr2-mod/01-requirements-sow.md');
    expect(component.openDocument.emit).toHaveBeenCalledWith({
      repo: 'rental-modern',
      path: 'docs/projects/rntmgr2-mod/01-requirements-sow.md',
      mdMode: 'preview'
    });

    component.openProjectFile('docs/projects/rntmgr2-mod/01-requirements-sow.md', 'edit');
    expect(component.openDocument.emit).toHaveBeenCalledWith({
      repo: 'rental-modern',
      path: 'docs/projects/rntmgr2-mod/01-requirements-sow.md',
      mdMode: 'edit'
    });

    component.runDiscoveryAndDraftSow();
    expect(component.askAgent.emit).toHaveBeenCalled();

    component.triggerGateAction('requirements', 'approve');
    expect(mockRest.updateModernizationProgram$).toHaveBeenCalledWith('rental-modern', 'rntmgr2-mod', {
      gateAction: { gate: 'requirements', action: 'approve' }
    });

    component.updateInstallGuide();
    expect(component.askAgent.emit).toHaveBeenCalledWith(
      jasmine.stringMatching(/04-install-guide\.md.*get_install_guide_template/)
    );
  });
});
