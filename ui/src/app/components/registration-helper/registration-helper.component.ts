import { Component, Input, ChangeDetectionStrategy } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';

@Component({
  selector: 'app-registration-helper',
  templateUrl: './registration-helper.component.html',
  styleUrls: ['./registration-helper.component.css'],
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: false
})
export class RegistrationHelperComponent {
  @Input() isTile: boolean = false;
  public dbType: 'oracle' | 'postgres' = 'oracle';
  public host: string = '';
  public port: number = 1521;
  public serviceName: string = '';
  public useFullConnectString: boolean = false;
  public fullConnectString: string = '';
  public sqlEnabled: boolean = false;
  public password: string = '';
  public showInstructions: boolean = false;

  constructor(
    private dialog: MatDialog
  ) {}

  public openDialog() {
    this.dialog.open(RegistrationHelperComponent, {
      width: '800px',
      maxHeight: '90vh'
    });
  }

  public generateInstructions() {
    this.showInstructions = true;
  }

  public get oracleSql(): string {
    const escapedPassword = this.password.replace(/"/g, '""');
    return `create user visulate identified by "${escapedPassword}";
alter user visulate account unlock;
grant create session to visulate;
grant select any dictionary to visulate;
grant select_catalog_role to visulate;`;
  }

  public get postgresSql(): string {
    const escapedPassword = this.password.replace(/'/g, "''");
    return `CREATE ROLE visulate WITH LOGIN PASSWORD '${escapedPassword}';
GRANT pg_read_all_data TO visulate;
GRANT pg_read_all_stats TO visulate;`;
  }

  public get envVarName(): string {
    const envSuffix = (this.serviceName || 'DB')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'DB';
    return `VISULATE_DB_PASSWORD_${envSuffix}`;
  }

  public get endpointsJson(): string {
    const connStr = this.useFullConnectString && this.dbType === 'oracle'
      ? this.fullConnectString
      : `${this.host}:${this.port}/${this.serviceName}`;

    const poolConfig = this.dbType === 'oracle'
      ? `,\n    "poolMin": 4,\n    "poolMax": 4,\n    "poolIncrement": 0`
      : '';

    return `{
  "namespace": "${this.serviceName}",
  "description": "${this.serviceName} Database",
  "sqlEnabled": ${this.sqlEnabled},
  "connect": {
    "poolAlias": "${this.serviceName}",
    "dbType": "${this.dbType}",
    "user": "visulate",
    "passwordEnv": "${this.envVarName}",
    "connectString": "${connStr}"${poolConfig}
  }
}`;
  }
}
