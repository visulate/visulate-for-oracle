/* !
 * Copyright 2019 Visulate LLC. All Rights Reserved.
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
import { BrowserModule } from '@angular/platform-browser';
import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';
import { BrowserAnimationsModule } from '@angular/platform-browser/animations';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { LayoutModule } from '@angular/cdk/layout';
import { CdkTableModule } from '@angular/cdk/table';
import { TextFieldModule } from '@angular/cdk/text-field';
import { OverlayModule } from '@angular/cdk/overlay';
import { PortalModule } from '@angular/cdk/portal';

import { MatCardModule } from '@angular/material/card';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatSelectModule } from '@angular/material/select';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatListModule } from '@angular/material/list';
import { MatTableModule } from '@angular/material/table';
import { MatExpansionModule } from '@angular/material/expansion';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatAutocompleteModule } from '@angular/material/autocomplete';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatGridListModule } from '@angular/material/grid-list';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatDialogModule } from '@angular/material/dialog';
import { MatSnackBarModule } from '@angular/material/snack-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatTabsModule } from '@angular/material/tabs';
import { MatMenuModule } from '@angular/material/menu';
import { MatDividerModule } from '@angular/material/divider';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';

import { AppRoutingModule } from './app-routing.module';
import { AppComponent } from './app.component';
import { DbSelectionComponent } from './components/db-selection/db-selection.component';
import { DbStepSelectionComponent } from './components/db-selection/db-step-selection.component';
import { MainNavComponent } from './components/main-nav/main-nav.component';
import { DbObjectListComponent } from './components/db-object-list/db-object-list.component';
import { DbContentComponent } from './components/db-content/db-content.component';
import { FindObjectComponent } from './components/find-object/find-object.component';
import { BreadcrumbsComponent } from './components/breadcrumbs/breadcrumbs.component';
import { RegistrationHelperComponent } from './components/registration-helper/registration-helper.component';
import { HideInternalPipe } from './models/hide-internal.pipe';

import { HighlightModule, HIGHLIGHT_OPTIONS } from 'ngx-highlightjs';
import { FilterObjectsComponent } from './components/filter-objects/filter-objects.component';
import { SqlComponent, TrimPipe } from './components/sql/sql.component';
import { SqlValidatorDirective } from './components/sql/sql.directive';
import { MarkdownModule } from 'ngx-markdown';
import { ChatComponent } from './components/chat/chat.component';
import { CredentialDialogComponent } from './components/credential-dialog/credential-dialog.component';
import { DiffDialogComponent } from './components/diff-dialog/diff-dialog.component';
import { FileViewerDialogComponent } from './components/file-viewer-dialog/file-viewer-dialog.component';
import { GitAuthDialogComponent } from './components/git-auth-dialog/git-auth-dialog.component';
import { GitCommitDialogComponent } from './components/git-commit-dialog/git-commit-dialog.component';
import { GitStatusDialogComponent } from './components/git-status-dialog/git-status-dialog.component';
import { GitRemoteDialogComponent } from './components/git-remote-dialog/git-remote-dialog.component';
import { GitAssociationsDialogComponent } from './components/git-associations-dialog/git-associations-dialog.component';
import { CopyToRepoDialogComponent } from './components/copy-to-repo-dialog/copy-to-repo-dialog.component';
import { ModernizationProgramComponent } from './components/modernization-program/modernization-program.component';
import { MonacoComponent } from './components/monaco/monaco.component';
import { RouteReuseStrategy } from '@angular/router';
import { CustomRouteReuseStrategy } from './custom-route-reuse-strategy';
import { StateService } from './services/state.service';
import { RestService } from './services/rest.service';

@NgModule({
  declarations: [
    AppComponent,
    DbSelectionComponent,
    DbStepSelectionComponent,
    MainNavComponent,
    DbObjectListComponent,
    DbContentComponent,
    FindObjectComponent,
    HideInternalPipe,
    FilterObjectsComponent,
    SqlComponent,
    TrimPipe,
    SqlValidatorDirective,
    ChatComponent,
    CredentialDialogComponent,
    DiffDialogComponent,
    FileViewerDialogComponent,
    GitAuthDialogComponent,
    GitCommitDialogComponent,
    GitStatusDialogComponent,
    GitRemoteDialogComponent,
    GitAssociationsDialogComponent,
    CopyToRepoDialogComponent,
    ModernizationProgramComponent,
    MonacoComponent,
    BreadcrumbsComponent,
    RegistrationHelperComponent
  ],
  imports: [
    BrowserModule,
    CommonModule,
    AppRoutingModule,
    BrowserAnimationsModule,
    CdkTableModule,
    TextFieldModule,
    FormsModule,
    ReactiveFormsModule,
    MatCardModule,
    MatToolbarModule,
    MatSelectModule,
    MatSidenavModule,
    MatTableModule,
    LayoutModule,
    MatButtonModule,
    MatIconModule,
    MatListModule,
    MatExpansionModule,
    MatSlideToggleModule,
    MatFormFieldModule,
    MatInputModule,
    MatAutocompleteModule,
    MatCheckboxModule,
    MatGridListModule,
    // MatProgressSpinnerModule,
    MatProgressBarModule,
    MatDialogModule,
    MatSnackBarModule,
    MatTooltipModule,
    MatTabsModule,
    MatMenuModule,
    MatDividerModule,
    OverlayModule,
    PortalModule,
    MarkdownModule.forRoot(),
    HighlightModule
  ],
  providers: [
    {
      provide: HIGHLIGHT_OPTIONS,
      useValue: {
        coreLibraryLoader: () => import('highlight.js/lib/core'),
        languages: {
          pgsql: () => import('highlight.js/lib/languages/pgsql'),
          sql: () => import('highlight.js/lib/languages/sql')
        }
      }
    },
    StateService,
    RestService,
    { provide: RouteReuseStrategy, useClass: CustomRouteReuseStrategy },
    provideAnimationsAsync(),
    provideHttpClient(withXhr(), withInterceptorsFromDi())
  ],
  bootstrap: [AppComponent]
})
export class AppModule { }
