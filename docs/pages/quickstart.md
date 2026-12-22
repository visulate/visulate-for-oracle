* TOC
{:toc id="toc"}
# Quickstart Guide

Running Visulate on a Virtual Machine.

## Before you begin

1. Identify an existing database that you want to publish or [create an Oracle 23 Free database in GCP](/pages/create-test-db.html) for testing. **Note:** the database may be visible from the public internet during this tutorial if you do not have a private connection to GCP (e.g via an Interconnect or VPN). A follow up activity will show you how to limit this visibility.
2. [Create a Visulate account](/pages/database-registration.html) in the database. Skip this step if you followed the [Oracle 23 Free database instructions](/pages/create-test-db.html).
3. Install Visulate from the [Google Cloud Marketplace](https://console.cloud.google.com/marketplace/details/visulate-llc-public/visulate-vm).

<ul class="actions">
  <li><a href="https://console.cloud.google.com/marketplace/details/visulate-llc-public/visulate-vm" class="button big">Go to Google Cloud Marketplace</a></li>
</ul>

## Post install setup

1. Wait for the VM to start and then use the Cloud Console or `gcloud compute ssh` to ssh into it.

2. Create a `.bash_profile` file in your home directory

    ```
    echo -e "# Source .bashrc if it exists\nif [ -f ~/.bashrc ]; then\n    source ~/.bashrc\nfi" > ~/.bash_profile
    ```

3. Create aliases for *update-visulate*, *docker-compose* and *sqlplus*

    ```
    echo "source /home/visulate/alias.env" >> ~/.bashrc
    source ~/.bashrc
    ```

4. Check for updates

    ```
    update-visulate

    latest: Pulling from docker/compose
    Digest: sha256:b60a020c0f68047b353a4a747f27f5e5ddb17116b7b018762edfb6f7a6439a82
    Status: Image is up to date for docker/compose:latest
    docker.io/docker/compose:latest
    2.0: Pulling from visulate-llc-public/visulate-for-oracle
    Digest: sha256:c09c621f9b5d419b8ec07d6ef4c6cd1003d40c9a7f035e8c4cf1d4ba5c4c135b
    Status: Image is up to date for gcr.io/visulate-llc-public/visulate-for-oracle:2.0
    gcr.io/visulate-llc-public/visulate-for-oracle:2.0
    2.0: Pulling from visulate-llc-public/visulate-for-oracle/ui
    Digest: sha256:32d073e0d67e1eca50756c940d720733cdd387e28da6a65ae445c751c9f9784e
    Status: Image is up to date for gcr.io/visulate-llc-public/visulate-for-oracle/ui:2.0
    gcr.io/visulate-llc-public/visulate-for-oracle/ui:2.0
    2.0: Pulling from visulate-llc-public/visulate-for-oracle/sql
    Digest: sha256:f4510ce604a17031cdd2e4e634ae89483e0c519753d10b392c0100ebb065ab4e
    Status: Image is up to date for gcr.io/visulate-llc-public/visulate-for-oracle/sql:2.0
    gcr.io/visulate-llc-public/visulate-for-oracle/sql:2.0
    2.0: Pulling from visulate-llc-public/visulate-for-oracle/proxy
    Digest: sha256:ddc6cbae74c01143d3ac22810ef0f1ca4a57165ad537edc0d3e2ae1258483616
    Status: Image is up to date for gcr.io/visulate-llc-public/visulate-for-oracle/proxy:2.0
    gcr.io/visulate-llc-public/visulate-for-oracle/proxy:2.0
    ```

## Start Visulate

The Visulate code is delivered as a series of docker containers using a docker compose file located in the `/home/visulate` directory. Navigate to that directory and run `docker-compose up -d` to start the application.

```
cd /home/visulate
docker-compose up -d

Starting reverseproxy ... done
Starting visapi       ... done
Starting vissql       ... done
Starting visui        ... done
```

Wait a few minutes then verify all 4 containers are running:

```
docker ps
CONTAINER ID   IMAGE                                                      COMMAND                  CREATED          STATUS                        PORTS                               NAMES
6ccc9b701592   gcr.io/visulate-llc-public/visulate-for-oracle/ui:2.0      "/docker-entrypoint.…"   11 minutes ago   Up About a minute (healthy)   80/tcp                              visui
ed7e88fbb0a7   gcr.io/visulate-llc-public/visulate-for-oracle/sql:2.0     "/bin/sh -c 'gunicor…"   11 minutes ago   Up About a minute (healthy)   5000/tcp                            vissql
34492d16bd07   gcr.io/visulate-llc-public/visulate-for-oracle/proxy:2.0   "/docker-entrypoint.…"   11 minutes ago   Up About a minute             0.0.0.0:80->80/tcp, :::80->80/tcp   reverseproxy
899942a4618e   gcr.io/visulate-llc-public/visulate-for-oracle:2.0         "/bin/sh -c 'exec np…"   11 minutes ago   Up About a minute (healthy)   3000/tcp                            visapi
```

### Open a firewall port to allow access on port 80

Use network tags or other mechanisms to open the VM for http traffic.


### Verify the instance

Navigate to the public IP address of the Visulate VM in a browser window

![UI Homepage](/images/ui-screen.png){: class="screenshot" tabindex="0" }

Edit the url changing "/database" to "/api/". This should make a call to the API server.  This calls the visulate API Server to request a summary of every registered database. We don't have any at the moment so the call returns an empty list. 

![Empty API Response](/images/empty-api-response.png){: class="screenshot" tabindex="0" }

Change "/api/" to "/api-docs/" to review the API documentation.

![Swagger UI](/images/swagger.png){: class="screenshot" tabindex="0" }


### Register a database

1. Login to the Visulate VM and use `sqlplus` to verify the connection to the [test database](/pages/create-test-db.html) you created earlier:

    ```
    user@vm-visulate-20240811 /home/visulate $ sqlplus visulate@10.0.0.31:1521/freepdb1

    SQL*Plus: Release 19.0.0.0.0 - Production on Sun Aug 11 20:19:17 2024
    Version 19.23.0.0.0

    Copyright (c) 1982, 2023, Oracle.  All rights reserved.

    Enter password:
    Last Successful login time: Sun Aug 11 2024 20:18:47 +00:00

    Connected to:
    Oracle Database 23ai Free Release 23.0.0.0.0 - Develop, Learn, and Run for Free
    Version 23.4.0.24.05

    SQL> exit
    Disconnected from Oracle Database 23ai Free Release 23.0.0.0.0 - Develop, Learn, and Run for Free
    Version 23.4.0.24.05
    ```

    **Note:** This command runs `sqlplus` from the same container that Visulate uses for database connections. Investigate and resolve any connection issues before continuing. If your database listener uses one-way TLS/TCPS (typically port `2484`), test with `tcps://host:2484/service`.

2. Stop Visulate:

    ```bash
    docker-compose down
    ```

3. Store the database password securely (do **not** put plaintext passwords in `endpoints.json`):

    Visulate resolves database credentials at runtime using either a mounted **secret file** (`passwordFile`, e.g., an in-memory `tmpfs` file populated by GCP Secret Manager CSI / Cloud Run / Kubernetes / Docker Secrets, or a `0600` file on a VM) or an **environment variable** (`passwordEnv`). Inline plaintext passwords are blocked in production (`NODE_ENV=production` or `ALLOW_PLAINTEXT_DB_PASSWORDS=false`).

    - **Option 1 (Secret file on the VM or synced from Secret Manager):**
      ```bash
      sudo mkdir -p /home/visulate/secrets
      printf '%s' 'your-visulate-db-password' | sudo tee /home/visulate/secrets/testdb_password >/dev/null
      sudo chmod 600 /home/visulate/secrets/testdb_password
      ```
      Mount `/home/visulate/secrets:/run/secrets:ro` on the `visapi` service in `docker-compose.yaml` and set `"passwordFile": "/run/secrets/testdb_password"`.

    - **Option 2 (Environment variable in `/home/visulate/.env`):**
      ```bash
      echo "VISULATE_DB_PASSWORD_TESTDB=your-visulate-db-password" | sudo tee -a /home/visulate/.env >/dev/null
      sudo chmod 600 /home/visulate/.env
      ```

4. Register the database in `/home/visulate/config/endpoints.json`:

    Both the API Server (`visapi`) and the SQL Query Engine (`vissql`) share this single pure JSON file (see `api-server/config/endpoints.example.json`). Set `"sqlEnabled": true` to allow read-only SQL Query Editor access for the database, or `"sqlEnabled": false` (the default) for catalog-only access:

    ```json
    {
      "endpoints": [
        {
          "namespace": "testdb",
          "description": "Example endpoint",
          "sqlEnabled": true,
          "connect": {
            "poolAlias": "testdb",
            "dbType": "oracle",
            "user": "visulate",
            "passwordEnv": "VISULATE_DB_PASSWORD_TESTDB",
            "connectString": "oratest.us-east1-b.c.visulate-llc-dev.internal:1521/free23pdb1",
            "poolMin": 4,
            "poolMax": 4,
            "poolIncrement": 0
          }
        }
      ]
    }
    ```

    > **Enabling one-way TLS / TCPS (no mTLS or Oracle Wallet required):** Set `"connectString": "oratest.example.internal:2484/free23pdb1"` and add `"tls": { "enabled": true, "matchServerDn": true }` (optionally specifying `"serverCertDn"`). For PostgreSQL, set `"dbType": "postgres"` and `"tls": { "enabled": true, "sslMode": "verify-full", "caCertFile": "/etc/ssl/certs/db-ca.pem" }`. Both the API Server and SQL Query Engine honor the same `tls` block automatically. See [Database Setup and Registration](/pages/database-registration.html) for full details.

5. Restart Visulate:

    ```bash
    docker-compose up -d
    ```



### Review your database and its data model
Open the Visulate UI. Try re-running the `/api/` call you made earlier. It should return a schema object summary for your database. Click on the Database dropdown list. You should see an entry called "testdb". Select the value and wait for the database report to run (may take a couple of seconds). The results will appear below the selection form. Scroll down the page to review.

![Visulate Opening Screen](/images/opening-screen.png){: class="screenshot" tabindex="0" }

Select a database user from the Schema drop down. Notice the database report is replaced by a schema one. Now select "TABLE" from the Object Type field to see a list of tables in the schema.

![List of tables](/images/table-list.png){: class="screenshot" tabindex="0" }

Click on one of the tables to open the table report. This report shows table details like its tablespace, number of rows, indexes, constraints, foreign keys and columns. A Download DDL link at the top of the page can be used to generate the data definition language SQL for the table.

![Table details](/images/table-details.png){: class="screenshot" tabindex="0" }

Scroll to the bottom of the page to see a list of objects (e.g. packages, package bodies and views) that reference the table.

![Dependencies](/images/dependencies.png){: class="screenshot" tabindex="0" }

Clicking on an object name in the dependency list will take you to a report showing its definition. For example, selecting a package body will open a report that shows the source code for the package body and a list of the SQL statement it contains.

![SQL Statements](/images/sql-statements.png){: class="screenshot" tabindex="0" }


Click on the search icon at the top (right) of the page to access the search form. Enter dba_objects in the search box and press return. This queries every registered database to find objects with a matching object_name (in our case we only have one registered database).

![Search](/images/search.png){: class="screenshot" tabindex="0" }

Click on one of the results to see its definition report.

![Search result](/images/search-result.png){: class="screenshot" tabindex="0" }

Click on the "Visulate" title at the top (center) of the screen to return to the homepage. Notice the Object Filter field has been populated with DBA_OBJECTS (the last search condition). Change this value to DBA_* and then select a database and schema. Notice the navigation lists are now filtered using this wildcard.

![Filter condition](/images/filter.png){: class="screenshot" tabindex="0" }


### Generate a CSV file

Open the Visulate UI and navigate to a database table. A query editor region is included at the top of the page. It contains an HTML form with username, password, sql query, bind variables and query option fields. Most of the fields are populated with default values.

![Query screen](/images/sql2csv.png){: class="screenshot" tabindex="0" }

Enter the database password for the schema where the table resides to enable the `Run Query` button. Note: database credentials are passed to the SQL Query Engine using a basic auth header. Make sure you are using a secure (https) connection before submitting the query (you may need to accept some browser warnings). Run the query and review the results.

A curl command appears below the results. Cut and paste this into a console window to execute the REST API call outside of the UI. Note you may need to pass `-k` or `--insecure` option if you haven't setup a TLS certificate

### Enable Google Gemini AI

1. Register an API key in [Google AI Studio](https://aistudio.google.com/app/apikey)

2. Add your key to `/home/visulate/.env` (restrict permissions to `600`). This ensures the key is available to all services (API Server and AI Agents):

    ```bash
    echo "GOOGLE_AI_KEY=your-google-api-key" | sudo tee -a /home/visulate/.env >/dev/null
    sudo chmod 600 /home/visulate/.env
    ```

3. Restart Visulate

    ```bash
    docker-compose down
    docker-compose up -d
    ```

> [!NOTE]
> **Enterprise & Assured Workloads (Vertex AI)**: If deploying in an Assured Workloads project or enterprise Google Cloud environment that requires IAM service account authorization and regional data residency instead of API keys, follow the [Vertex AI Deployment Guide](/pages/vertex-ai-deployment.html).


4. Navigate to a database table screen and start asking questions


    ![Visulate Gen AI](/images/gen-ai.png){: class="screenshot" tabindex="0" }

    Click the expand icon at the top right of the chat window to expand to full screen


    ![Visulate Gen AI](/images/gen-ai-fullscreen.png){: class="screenshot" tabindex="0" }


## Next Steps

- [Configure Network Security and IAP](/pages/network-security.html) to control access and protect your instance
- [Register additional databases](/pages/database-registration.html) to expand your AI-powered catalog
- Delete the VM when you're done with the tutorial to avoid incurring further charges.
- If you created an Oracle 23 Free VM, remember to delete it as well.
