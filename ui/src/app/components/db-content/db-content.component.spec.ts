/* !
 * Copyright 2019, 2020 Visulate LLC. All Rights Reserved.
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

import { NO_ERRORS_SCHEMA } from '@angular/core';
import { waitForAsync, ComponentFixture, TestBed } from '@angular/core/testing';
import { MatTableModule } from '@angular/material/table';
import { MatExpansionModule } from '@angular/material/expansion';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatCardModule } from '@angular/material/card';
import { MatSelectModule } from '@angular/material/select';
import { FormsModule, ReactiveFormsModule} from '@angular/forms';
import { MatListModule} from '@angular/material/list';
import { BrowserAnimationsModule } from '@angular/platform-browser/animations';
import { HighlightModule, HIGHLIGHT_OPTIONS } from 'ngx-highlightjs';
import { MatAutocompleteModule } from '@angular/material/autocomplete';
import { MatInputModule} from '@angular/material/input';

import { provideHttpClientTesting } from '@angular/common/http/testing';
import { RouterTestingModule } from '@angular/router/testing';

import { DbContentComponent } from './db-content.component';
import { DbSelectionComponent } from '../db-selection/db-selection.component';
import { DbStepSelectionComponent } from '../db-selection/db-step-selection.component';
import { DbObjectListComponent} from '../db-object-list/db-object-list.component';
import { FilterObjectsComponent } from '../filter-objects/filter-objects.component';
import { RegistrationHelperComponent } from '../registration-helper/registration-helper.component';
import { MatDialogModule } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';
import { of } from 'rxjs';
import { RestService } from '../../services/rest.service';
import { StateService } from '../../services/state.service';
import { CurrentContextModel } from '../../models/current-context.model';

describe('DbContentComponent', () => {
  let component: DbContentComponent;
  let fixture: ComponentFixture<DbContentComponent>;

  beforeEach(waitForAsync(() => {
    TestBed.configureTestingModule({
      declarations: [DbContentComponent, DbSelectionComponent, DbStepSelectionComponent, DbObjectListComponent, FilterObjectsComponent, RegistrationHelperComponent],
      imports: [MatTableModule,
        BrowserAnimationsModule,
        MatExpansionModule,
        MatSlideToggleModule,
        HighlightModule,
        FormsModule,
        MatCardModule,
        MatListModule,
        MatSelectModule, ReactiveFormsModule,
        MatAutocompleteModule, MatInputModule,
        MatDialogModule,
        MatIconModule,
        RouterTestingModule],
      providers: [
        provideHttpClient(withXhr(), withInterceptorsFromDi()),
        provideHttpClientTesting(),
        {
          provide: HIGHLIGHT_OPTIONS,
          useValue: {
            coreLibraryLoader: () => import('highlight.js/lib/core'),
            languages: {
              pgsql: () => import('highlight.js/lib/languages/pgsql'),
              sql: () => import('highlight.js/lib/languages/sql')
            }
          }
        }
      ],
      schemas: [NO_ERRORS_SCHEMA]
    })
      .compileComponents();
  }));

  beforeEach(() => {
    fixture = TestBed.createComponent(DbContentComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should have aiPanelExpanded default to false', () => {
    expect(component.aiPanelExpanded).toBe(false);
  });

  it('should expand only the first property with rows on processObject', () => {
    const mockDetails = {
      objectProperties: [
        { title: 'Empty Section', description: 'No rows', display: [], link: '', rows: [] },
        { title: 'Columns', description: 'Table columns', display: ['name'], link: '', rows: [{ name: 'ID' }, { name: 'NAME' }] },
        { title: 'Constraints', description: 'Table constraints', display: ['name'], link: '', rows: [{ name: 'PK_EMP' }] },
        { title: 'Indexes', description: 'Table indexes', display: ['name'], link: '', rows: [{ name: 'IDX_EMP' }] }
      ]
    } as any;

    component.processObject(mockDetails);

    expect(mockDetails.objectProperties[0].expanded).toBe(false);
    expect(mockDetails.objectProperties[1].expanded).toBe(true);
    expect(mockDetails.objectProperties[2].expanded).toBe(false);
    expect(mockDetails.objectProperties[3].expanded).toBe(false);
  });

  it('should preserve aiPanelExpanded state during navigation / subsequent processObject calls', () => {
    expect(component.aiPanelExpanded).toBe(false);

    // User expands Agentic AI tile
    component.aiPanelExpanded = true;
    expect(component.aiPanelExpanded).toBe(true);

    // User navigates to a new page (processObject called with new details)
    const page1Details = {
      objectProperties: [
        { title: 'Columns', description: '', display: [], link: '', rows: [{ a: 1 }] },
        { title: 'Constraints', description: '', display: [], link: '', rows: [{ b: 2 }] }
      ]
    } as any;
    component.processObject(page1Details);

    // Agentic AI remains open during navigation
    expect(component.aiPanelExpanded).toBe(true);
    // Only the first property on the new page is open
    expect(page1Details.objectProperties[0].expanded).toBe(true);
    expect(page1Details.objectProperties[1].expanded).toBe(false);

    // User closes Agentic AI tile
    component.aiPanelExpanded = false;

    // User navigates to another page
    const page2Details = {
      objectProperties: [
        { title: 'Tables', description: '', display: [], link: '', rows: [{ c: 3 }] },
        { title: 'Views', description: '', display: [], link: '', rows: [{ d: 4 }] }
      ]
    } as any;
    component.processObject(page2Details);

    // Agentic AI remains closed
    expect(component.aiPanelExpanded).toBe(false);
    expect(page2Details.objectProperties[0].expanded).toBe(true);
    expect(page2Details.objectProperties[1].expanded).toBe(false);
  });

  it('should clear objectDetails, ddlLink, and relatedCodeFiles when navigating to home page with no endpoint', () => {
    component.objectDetails = {
      objectProperties: [
        { title: 'Columns', description: '', display: [], link: '', rows: [{ a: 1 }] }
      ]
    } as any;
    component.ddlLink = 'http://some-ddl';
    component.relatedCodeFiles = ['file1.sql'];
    component.associatedRepo = 'my-repo';

    const homeContext = {
      currentContext: {
        endpoint: '',
        owner: '',
        objectType: '',
        objectName: '',
        filter: '',
        showInternal: false,
        objectList: []
      },
      changeSummary: {
        endpointDiff: true,
        ownerDiff: true,
        objectTypeDiff: true,
        objectNameDiff: true,
        filterDiff: false,
        showInternalDiff: false
      }
    } as any;

    component.processContextChange(homeContext);

    expect(component.objectDetails).toBeUndefined();
    expect(component.ddlLink).toBe('');
    expect(component.relatedCodeFiles.length).toBe(0);
    expect(component.associatedRepo).toBe('');
  });

  it('should copy text to clipboard and track copiedKey on success', async () => {
    if (navigator.clipboard) {
      spyOn(navigator.clipboard, 'writeText').and.returnValue(Promise.resolve());
    }
    spyOn(document, 'execCommand').and.callFake(() => true);
    component.copyToClipboard('psql -h localhost', 'ep1-cli');
    await Promise.resolve();
    expect(component.copiedKey).toBe('ep1-cli');
  });

  it('should not set copiedKey when copy fails', async () => {
    if (navigator.clipboard) {
      spyOn(navigator.clipboard, 'writeText').and.returnValue(Promise.reject('error'));
    }
    spyOn(document, 'execCommand').and.callFake(() => false);
    component.copyToClipboard('psql -h localhost', 'ep1-cli');
    await Promise.resolve();
    expect(component.copiedKey).toBe('');
  });

  it('should render Trigger Body in #source-code with line numbers', async () => {
    const triggerDetails = {
      objectProperties: [
        {
          title: 'Trigger Details',
          description: '',
          display: ['Table Name'],
          rows: [{ 'Table Name': 'EMPLOYEES' }]
        },
        {
          title: 'Referencing Names',
          description: '',
          display: ['Referencing Names'],
          rows: [{ 'Referencing Names': 'REFERENCING NEW AS NEW OLD AS OLD' }]
        },
        {
          title: 'Trigger Body',
          description: 'PL/SQL trigger body',
          display: ['Line', 'Text'],
          expanded: true,
          rows: [
            { Line: 1, Text: 'TRIGGER secure_employees\n' },
            { Line: 2, Text: 'BEGIN\n' },
            { Line: 3, Text: '  secure_dml;\n' },
            { Line: 4, Text: 'END;' }
          ]
        }
      ]
    } as any;

    fixture.destroy();

    const stateService = TestBed.inject(StateService);
    stateService.setCurrentContext(new CurrentContextModel('pdb22', 'HR', 'TRIGGER', 'SECURE_EMPLOYEES', '', false, []));

    const localFixture = TestBed.createComponent(DbContentComponent);
    const localComponent = localFixture.componentInstance;
    spyOn(localComponent, 'processContextChange').and.callFake(() => {});
    localComponent.ngOnInit();
    localComponent.aiEnabled = false;
    localComponent.objectDetails = triggerDetails;
    localFixture.detectChanges();

    const compiled = localFixture.nativeElement as HTMLElement;
    const sourceCodePre = compiled.querySelector('#source-code');
    expect(sourceCodePre).toBeTruthy();
    const lines = sourceCodePre?.querySelectorAll('.line');
    expect(lines?.length).toBe(4);
    expect(lines?.[0].textContent?.trim()).toBe('1');
    expect(lines?.[3].textContent?.trim()).toBe('4');
  });

  it('should display associated repository badge in Agentic AI panel header when database has linked repo', () => {
    localStorage.setItem('visulate_db_repo_associations', JSON.stringify({
      dbToRepo: { pdb21: 'odoo-repo' }
    }));

    fixture.destroy();

    const stateService = TestBed.inject(StateService);
    stateService.saveAiEnabled(true);
    stateService.setCurrentContext(new CurrentContextModel('pdb21', '', '', '', '', false, []));

    const localFixture = TestBed.createComponent(DbContentComponent);
    const localComponent = localFixture.componentInstance;
    localComponent.currentContext = new CurrentContextModel('pdb21', '', '', '', '', false, []);
    localComponent.associatedRepo = 'odoo-repo';
    spyOn(localComponent, 'processContextChange').and.callFake(() => {});
    localComponent.ngOnInit();
    localFixture.detectChanges();

    expect(localComponent.associatedRepo).toBe('odoo-repo');
    const compiled = localFixture.nativeElement as HTMLElement;
    const badge = compiled.querySelector('.repo-badge');
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toContain('odoo-repo');
  });

  it('should NOT display associated repository badge on home page with no database selected', () => {
    localStorage.setItem('visulate_db_repo_associations', JSON.stringify({
      dbToRepo: { pdb21: 'odoo-repo' }
    }));

    fixture.destroy();

    const stateService = TestBed.inject(StateService);
    stateService.saveAiEnabled(true);
    // Simulate deselecting database or visiting home page with no database
    stateService.deselectDatabase();

    const localFixture = TestBed.createComponent(DbContentComponent);
    const localComponent = localFixture.componentInstance;
    localComponent.ngOnInit();
    localFixture.detectChanges();

    expect(localComponent.associatedRepo).toBe('');
    const compiled = localFixture.nativeElement as HTMLElement;
    const badge = compiled.querySelector('.repo-badge');
    expect(badge).toBeFalsy();
  });

  it('should navigate to Application Workbench when associated repository badge is clicked', () => {
    localStorage.setItem('visulate_db_repo_associations', JSON.stringify({
      dbToRepo: { pdb21: 'odoo-repo' }
    }));

    fixture.destroy();

    const stateService = TestBed.inject(StateService);
    stateService.saveAiEnabled(true);
    stateService.setCurrentContext(new CurrentContextModel('pdb21', '', '', '', '', false, []));

    const localFixture = TestBed.createComponent(DbContentComponent);
    const localComponent = localFixture.componentInstance;
    localComponent.currentContext = new CurrentContextModel('pdb21', '', '', '', '', false, []);
    localComponent.associatedRepo = 'odoo-repo';
    spyOn(localComponent, 'processContextChange').and.callFake(() => {});
    spyOn(localComponent.router, 'navigate');

    localComponent.ngOnInit();
    localFixture.detectChanges();

    const compiled = localFixture.nativeElement as HTMLElement;
    const badge = compiled.querySelector('.repo-badge') as HTMLElement;
    expect(badge).toBeTruthy();

    badge.click();
    expect(localComponent.router.navigate).toHaveBeenCalledWith(['/workbench'], {
      queryParams: {
        projectId: 'odoo-repo',
        db: 'pdb21'
      }
    });
  });

  it('should refresh database metadata and active object while preserving AI chat history and session', () => {
    const stateService = TestBed.inject(StateService);
    const restService = TestBed.inject(RestService);

    // Seed active AI context that must survive refresh
    stateService.clearChatHistory();
    const initialSession = stateService.getSessionId();
    stateService.addMessage({ user: 'You', text: 'Analyze table EMPLOYEES' });
    stateService.addMessage({ user: 'Visulate', text: 'EMPLOYEES stores staff records.' });

    const ctx = new CurrentContextModel('pdb21', 'HR', 'TABLE', 'EMPLOYEES', '', false, ['EMPLOYEES']);
    component.currentContext = ctx;

    const clearCacheSpy = spyOn(restService, 'clearDatabaseCache').and.callThrough();
    const endpointsSpy = spyOn(restService, 'getEndpoints$').and.returnValue(of({
      databases: [{ endpoint: 'pdb21', dbType: 'oracle', schemas: [] }],
      setErrorMessage: () => {}
    } as any));
    const listSpy = spyOn(restService, 'getObjectList$').and.returnValue(of(['EMPLOYEES', 'NEW_TABLE_FROM_SQLPLUS']));
    const detailsSpy = spyOn(restService, 'getObjectDetails$').and.returnValue(of({
      objectProperties: [
        { title: 'Columns', description: '', display: ['name'], link: '', rows: [{ name: 'NEW_COL' }] }
      ]
    } as any));
    spyOn(component, 'loadRelatedCodeFiles');

    stateService.triggerDatabaseRefresh();

    expect(clearCacheSpy).toHaveBeenCalled();
    expect(endpointsSpy).toHaveBeenCalledWith('*', true);
    expect(listSpy).toHaveBeenCalledWith('pdb21', 'HR', 'TABLE', '*', '*', true);
    expect(detailsSpy).toHaveBeenCalledWith('pdb21', 'HR', 'TABLE', 'EMPLOYEES', true);
    expect(component.objectDetails.objectProperties[0].rows[0]['name']).toBe('NEW_COL');
    expect(ctx.objectList).toContain('NEW_TABLE_FROM_SQLPLUS');

    // AI context must remain intact
    expect(stateService.getSessionId()).toBe(initialSession);
    expect(stateService.getChatHistory().length).toBe(2);
    expect(stateService.getChatHistory()[0].text).toBe('Analyze table EMPLOYEES');
  });

  it('should not recurse infinitely when an earlier endpoints$ subscriber synchronously emits currentContext$', () => {
    const stateService = TestBed.inject(StateService);
    const restService = TestBed.inject(RestService);

    // Simulate MainNavComponent subscribing to endpoints$ BEFORE DbContentComponent updates endpointList
    const navSub = stateService.endpoints$.subscribe(ep => {
      if (ep.databases && ep.databases.length > 0) {
        stateService.setCurrentContext(new CurrentContextModel('', '', '', '', '', false, []));
      }
    });

    try {
      const cachedEndpoints = {
        databases: [{ endpoint: 'pdb21', dbType: 'oracle', schemas: [] }],
        setErrorMessage: () => {}
      } as any;
      const endpointsSpy = spyOn(restService, 'getEndpoints$').and.returnValue(of(cachedEndpoints));

      const freshFixture = TestBed.createComponent(DbContentComponent);
      const freshComponent = freshFixture.componentInstance;
      freshComponent.ngOnInit();

      expect(endpointsSpy).toHaveBeenCalledTimes(1);
      expect(freshComponent.endpointList).toBe(cachedEndpoints);
      freshFixture.destroy();
    } finally {
      navSub.unsubscribe();
    }
  });
});


