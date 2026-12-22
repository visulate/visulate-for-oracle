* TOC
{:toc id="toc"}

# Visulate GKE quickstart
This page shows you how to create a Visulate instance and connect it to an Oracle database on Google Kubernetes Engine (GKE).

Allow around 60 minutes to complete this tutorial.


## Kubernetes Deployment

How to create a Visulate instance on Google Cloud Platform (GCP) and connect it to an Oracle database.


### Before you begin
1. Identify or [create a Kubernetes cluster](https://cloud.google.com/kubernetes-engine/docs/quickstart) in Google Cloud.
2. Install Visulate from the Google Cloud Marketplace Console

<a href="https://console.cloud.google.com/marketplace/details/visulate-llc-public/visulate-for-oracle"
   class="button big" target="_blank">Go to Google Cloud Marketplace</a>

### Configure an instance

Review the terms of service and click the `Purchase Plan` button followed by the `Configure` button.

Complete the deploy screen

![Deploy Screen](/images/mp-deploy-visulate.png){: class="screenshot" tabindex="0" tabindex="0"}

- Select or create a namespace
- Change the default instance name to visulate-01 (see note below)
- Accept the defaults for the remaining fields and press the `Deploy` button

### Wait for instance to reach ready state

It may take a few minutes for the instance to deploy

![Components Pending](/images/mp-components-pending.png){: class="screenshot" tabindex="0" }

### Create a Load Balancer

Visulate creates an Nginx proxy service which exposes a network endpoint group (NEG). Create a load balancer with the NEG as a backend

1. Navigate to [Google Cloud Load balancing](https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers) and click the `+ CREATE LOAD BALANCER` link at the top of the screen
2. Select the following options on the setup screen
    1. Application Load Balancer (HTTP/HTTPS)
    2. Public facing (external)
    3. Global
    4. Global external Application Load Balancer
3. Connect the the load balancer to NEG

### Verify the instance

Click on the Load balancer IP address to open the Visulate UI. Rewrite rules should append "/database" to the ip address as shown in the screenshot below.

![UI Homepage](/images/ui-screen.png){: class="screenshot" tabindex="0" }

Edit the url changing "/database" to "/api/". This should make a call to the API server.

![Empty API Response](/images/empty-api-response.png){: class="screenshot" tabindex="0" }

Change "/api/" to "/api-docs/" to review the API documentation.

![Swagger UI](/images/swagger.png){: class="screenshot" tabindex="0" }

At this point you have a Visulate instance running. Now we need to connect it to an Oracle database.

### Create a database user in the database you want to document

Login to SQL*Plus as SYSTEM, create a database user called "VISULATE" and grant CREATE SESSION, SELECT_CATALOG_ROLE and SELECT ANY DICTIONARY privileges to it:
```
create user visulate identified by &password;
alter user visulate account unlock;
grant create session to visulate;
grant select any dictionary to visulate;
grant select_catalog_role to visulate;
```
Note: the API server runs a query on startup to verify account privileges. It drops the connection if the account does not have the required grants **or if the account has more privileges than it needs**. See the [database setup guide](/pages/database-setup.html) for additional details.


### Register your database connection

Visulate resolves database passwords at runtime from mounted secret files (`passwordFile`) or environment variables (`passwordEnv`), avoiding plaintext credentials in configuration files.

1. Create a unified pure JSON endpoint registration file called `endpoints.json` (shared by both API Server and Query Engine — no plaintext passwords):
   ```json
   {
     "endpoints": [
       {
         "namespace": "vis13",
         "description": "Test instance",
         "sqlEnabled": true,
         "connect": {
           "poolAlias": "vis13",
           "dbType": "oracle",
           "user": "visulate",
           "passwordFile": "/run/secrets/visulate-db/vis13_password",
           "connectString": "dev115.visulate.net:2484/vis13",
           "tls": {
             "enabled": true,
             "matchServerDn": true
           },
           "poolMin": 4,
           "poolMax": 4,
           "poolIncrement": 0
         }
       }
     ]
   }
   ```
   *(Set `"sqlEnabled": false` or omit it for catalog-only production environments where ad-hoc SQL queries should be disabled. Omit the `"tls"` block and use port `1521` if your database does not yet use one-way TLS/TCPS.)*

2. Store the non-sensitive endpoint catalog and the database password separately:
   - **Recommended on GCP / GKE:** Store the database password in **Google Cloud Secret Manager** and mount it as a read-only in-memory file at `/run/secrets/visulate-db/vis13_password` using the [Secret Manager CSI Driver](https://cloud.google.com/secret-manager/docs/secret-manager-managed-csi-component) (so credentials are pulled at runtime without touching Kubernetes etcd or config files).
   - **Create the shared `endpoints.json` ConfigMap (and optional K8s Secret if not using Secret Manager CSI):**
     ```shell
     # Non-sensitive endpoint catalog (mounted into both API Server and SQL Query Engine)
     kubectl create configmap visulate-endpoints --from-file=endpoints.json=./endpoints.json

     # Separate password secret mounted ONLY into the API Server pod at /run/secrets/visulate-db/vis13_password
     kubectl create secret generic visulate-db-passwords --from-literal=vis13_password='<STRONG_PASSWORD>'
     ```

3. Open the API deployment screen (from GCP -> Kubernetes Engine -> Workloads), press `Edit`, point `config-endpoints-volume` to `visulate-endpoints`, and mount `visulate-db-passwords` (or your Secret Manager CSI volume) read-only at `/run/secrets/visulate-db` (also point the SQL Query Engine deployment's `config-endpoints-volume` to the same `visulate-endpoints` ConfigMap — do **not** mount `db-passwords` into the SQL pod):

![API Deployment Screen](/images/api-deployment.png){: class="screenshot" tabindex="0" }

![Edit API Deployment](/images/edit-api-deployment.png){: class="screenshot" tabindex="0" }

```yaml
      volumeMounts:
      - name: config-endpoints-volume
        mountPath: /visulate-server/config/endpoints.json
        subPath: endpoints.json
        readOnly: true
      - name: db-passwords
        mountPath: /run/secrets/visulate-db
        readOnly: true
      volumes:
      - name: config-endpoints-volume
        configMap:
          name: visulate-endpoints
      - name: db-passwords
        secret:
          defaultMode: 0400
          secretName: visulate-db-passwords
```

Press `Save` and wait for a new pod to deploy replacing the previous revision.

Note: See the [database registration guide](/pages/database-registration.html) for full details on runtime secret resolution (`passwordFile`, `passwordEnv`) and one-way TLS/TCPS.

### Review your database and its data model
Open the Visulate UI (using the load balancer IP address assigned by the Ingress). Click on the Database dropdown list. You should see an entry called "vis13". Select the value and wait for the database report to run (may take a couple of seconds). The results will appear below the selection form. Scroll down the page to review.

![Visulate Opening Screen](/images/opening-screen.png){: class="screenshot" tabindex="0" }

Select a database user from the Schema drop down. Notice the database report is replaced by a schema one. Now select "TABLE" from the Object Type field to see a list of tables in the schema.

![List of tables](/images/table-list.png){: class="screenshot" tabindex="0" }

Click on one of the tables to open the table report. This report shows table details like its tablespace, number of rows, indexes, constraints, foreign keys and columns. A Download DDL link at the top of the page can be used to generate the data definition language SQL for the table.

![Table details](/images/table-details.png){: class="screenshot" tabindex="0" }

Scroll to the bottom of the page to see a list of objects (e.g. packages, package bodies and views) that reference the table.

![Dependencies](/images/dependencies.png){: class="screenshot" tabindex="0" }

Clicking on an object name in the dependency list will take you to a report showing its definition. For example, selecting a package body will open a report that shows the source code for the package body and a list of the SQL statement it contains.

![SQL Statements](/images/sql-statements.png){: class="screenshot" tabindex="0" }

Open the hamburger menu at the top (left) of the page. This provides a quick way to access other objects of the same type in the schema.

![Hamburger menu](/images/hamburger-menu.png){: class="screenshot" tabindex="0" }

Click on the search icon at the top (right) of the page to access the search form. Enter dba_objects in the search box and press return. This queries every registered database to find objects with a matching object_name (in our case we only have one registered database).

![Search](/images/search.png){: class="screenshot" tabindex="0" }

Click on one of the results to see its definition report.

![Search result](/images/search-result.png){: class="screenshot" tabindex="0" }

Click on the "Visulate" title at the top (center) of the screen to return to the homepage. Notice the Object Filter field has been populated with DBA_OBJECTS (the last search condition). Change this value to DBA_* and then select a database and schema. Notice the navigation lists are now filtered using this wildcard.

![Filter condition](/images/filter.png){: class="screenshot" tabindex="0" }

### SQL Query Engine Configuration

The SQL Query Engine exposes a REST API to generate CSV files from user supplied SQL. Access to this feature is controlled by a configuration file. This allows a DBA to limit the list of database environments that allow SQL access. For example, they may wish to allow access for development databases but not production.

Use the `/endpoints` API to generate a configuration file for your database:

```shell
curl http://load-balancer-ip/endpoints/ > endpoints.json
```

Generate a kubernetes secret from the file with a key of `endpoints.json`:

```shell
kubectl create secret generic sql-endpoints --from-file=endpoints.json=./endpoints.json
```

Edit the config-endpoints-volume entry in the deployment manifest for the SQL query engine deployment (`-sql` suffix):

```yaml
      volumes:
      - name: config-endpoints-volume
        secret:
          defaultMode: 420
          secretName: sql-endpoints
```

Follow the steps outlined in the [database registration](#register-your-database-connection) process above or review the [Query engine configuration guide](/pages/query-engine-config.html) for detailed instructions.

### Generate a CSV file

Open the Visulate UI and navigate to a database table. A query editor region is included at the top of the page. It contains an HTML form with username, password, sql query, bind variables and query option fields. Most of the fields are populated with default values.

![Query screen](/images/sql2csv.png){: class="screenshot" tabindex="0" }

Enter the database password for the schema where the table resides to enable the `Run Query` button. Note: database credentials are passed to the SQL Query Engine using a basic auth header. Make sure you are using a secure (https) connection before submitting the query (you may need to accept some browser warnings). Run the query and review the results.

A curl command appears below the results. Cut and paste this into a console window to execute the REST API call outside of the UI. Note you may need to pass `-k` or `--insecure` option if you haven't [setup a TLS certificate](/pages/tls-cert.html)

### Enable Google Gemini AI

1. Register an API key in [Google AI Studio](https://aistudio.google.com/app/apikey)

2. Open the API deployment screen (from GCP -> Kubernetes Engine -> Workloads) and enter a value for the `GOOGLE_AI_KEY` as shown below:

    ```
        spec:
          containers:
          - env:
            - name: CORS_ORIGIN_WHITELIST
            - name: GOOGLE_AI_KEY
              value: <add-api-key-value-here>
            image: gcr.io/visulate-for-oracle/visulate-for-oracle:20.1.3
            imagePullPolicy: IfNotPresent
            livenessProbe:
              failureThreshold: 3
              httpGet:
                path: /endpoints/
                port: 3000
                scheme: HTTP
              initialDelaySeconds: 180
              periodSeconds: 60
              successThreshold: 1
              timeoutSeconds: 20
            name: visulate-for-oracle-api
    ```

3. Save your changes and wait for the deployment to redeploy.

4. Navigate to a database table screen and start asking questions


    ![Visulate Gen AI](/images/gen-ai.png){: class="screenshot" tabindex="0" }



### Clean up

- Use the Kubernetes Engine -> Applications screen to delete the instance. Select the check box next to the application name then press the `Delete` button at the top of the screen

![Delete Visulate](/images/mp-delete-app.png){: class="screenshot" tabindex="0" }

- Delete the GKE Cluster if it is no longer required.
- Drop the visulate user from the database. Login to SQL*Plus as SYSTEM and run `drop user visulate cascade;`
- Verify the Load balancer that was created to support the Ingress resource has been removed (see the [troubleshooting guide](/pages/troubleshooting.html#orphaned-network-resources) for details).