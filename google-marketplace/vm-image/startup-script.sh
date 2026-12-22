#!/bin/bash
# Start Docker service
systemctl start docker

# Image repository and version
IMAGE_REPO="gcr.io/visulate-llc-public"
VERSION="3.0"


# Pull the Docker container images
# These may fail if the VM has no public IP, but the script will continue
# if the images were pre-installed in the VM image.
# Use official docker:cli (Compose V2) instead of deprecated EOL docker/compose:latest
docker pull docker:cli || echo "Warning: Failed to pull docker:cli"
docker pull ${IMAGE_REPO}/visulate-for-oracle:${VERSION} || echo "Warning: Failed to pull visapi"
docker pull ${IMAGE_REPO}/visulate-for-oracle/ui:${VERSION} || echo "Warning: Failed to pull visui"
docker pull ${IMAGE_REPO}/visulate-for-oracle/sql:${VERSION} || echo "Warning: Failed to pull vissql"
docker pull ${IMAGE_REPO}/visulate-for-oracle/proxy:${VERSION} || echo "Warning: Failed to pull proxy"
docker pull ${IMAGE_REPO}/visulate-for-oracle/ai-agent:${VERSION} || echo "Warning: Failed to pull ai-agent"

# Create visulate directory if it doesn't exist
if [ ! -d /home/visulate ]; then
  mkdir /home/visulate
fi

# Create a config directory if it doesn't exist
if [ ! -d /home/visulate/config ]; then
  mkdir /home/visulate/config

  # copy the API server config files from the container to the host
  api_container=$(docker create --rm ${IMAGE_REPO}/visulate-for-oracle:${VERSION})
  docker cp "$api_container:/visulate-server/config/." /home/visulate/config/
  docker rm "$api_container"

  # Create unified endpoints.json (shared by API server and Query Engine; passwords supplied at runtime via env/secret files)
  rm -f /home/visulate/config/database.js
  cat << EOF > /home/visulate/config/endpoints.json
{
  "endpoints": [
    {
      "namespace": "ORCL1",
      "description": "First Oracle Database",
      "sqlEnabled": true,
      "connect": {
        "poolAlias": "ORCL1",
        "dbType": "oracle",
        "user": "VISULATE",
        "passwordEnv": "VISULATE_DB_PASSWORD_ORCL1",
        "connectString": "10.0.0.1:1521/ORCL1",
        "poolMin": 4,
        "poolMax": 4,
        "poolIncrement": 0
      }
    },
    {
      "namespace": "ORCL2",
      "description": "Second Oracle Database",
      "sqlEnabled": false,
      "connect": {
        "poolAlias": "ORCL2",
        "dbType": "oracle",
        "user": "VISULATE",
        "passwordEnv": "VISULATE_DB_PASSWORD_ORCL2",
        "connectString": "db.example.com:1521/ORCL2",
        "poolMin": 4,
        "poolMax": 4,
        "poolIncrement": 0
      }
    }
  ]
}
EOF
fi

# Create visulate-downloads directory if it doesn't exist
if [ ! -d /home/visulate/downloads ]; then
  mkdir /home/visulate/downloads
  chmod 777 /home/visulate/downloads
fi

# Create repos directory if it doesn't exist
if [ ! -d /home/visulate/repos ]; then
  mkdir /home/visulate/repos
  chmod 777 /home/visulate/repos
fi

# Create docker-compose.yml if not already present
if [ ! -f /home/visulate/docker-compose.yaml ]; then
cat << EOF > /home/visulate/docker-compose.yaml
version: "3.8"
services:
  reverseproxy:
    image: ${IMAGE_REPO}/visulate-for-oracle/proxy:${VERSION}
    container_name: reverseproxy
    ports:
      - 80:80
    networks:
      - visulate_network

  visapi:
    image: ${IMAGE_REPO}/visulate-for-oracle:${VERSION}
    container_name: visapi
    hostname: visapi
    depends_on:
      - reverseproxy
    expose:
      - "3000"
    volumes:
      - /home/visulate/config:/visulate-server/config
      - visulate-downloads:/visulate-server/downloads
      - ./repos:/app/repos
    environment:
      - GOOGLE_AI_KEY=\${GOOGLE_AI_KEY}
      - GOOGLE_API_KEY=\${GOOGLE_API_KEY:-\${GOOGLE_AI_KEY}}
      - GOOGLE_GENAI_USE_VERTEXAI=\${GOOGLE_GENAI_USE_VERTEXAI:-false}
      - GOOGLE_CLOUD_PROJECT=\${GOOGLE_CLOUD_PROJECT}
      - GOOGLE_CLOUD_LOCATION=\${GOOGLE_CLOUD_LOCATION:-us}
      - VISULATE_AI_MODEL=\${VISULATE_AI_MODEL:-}
      - GEMINI_MODEL=\${GEMINI_MODEL:-}
      - CORS_ORIGIN_WHITELIST=\${CORS_ORIGIN_WHITELIST}
      - VISULATE_DB_PASSWORD=\${VISULATE_DB_PASSWORD:-}
      - VISULATE_DB_PASSWORD_FILE=\${VISULATE_DB_PASSWORD_FILE:-}
      - ALLOW_PLAINTEXT_DB_PASSWORDS=\${ALLOW_PLAINTEXT_DB_PASSWORDS:-false}
      - VISULATE_AGENT_URL=http://ai-agent:10000/agent/generate
      - COMMENT_GENERATOR_URL=http://ai-agent:10003/agent/generate
      - INVALID_OBJECTS_URL=http://ai-agent:10006/agent/generate
      - APP_DEVELOPER_URL=http://ai-agent:10007/agent/generate
      - TEST_DATA_GENERATOR_URL=http://ai-agent:10008/agent/generate
      - SCHEMA_COMPARISON_URL=http://ai-agent:10009/agent/generate
      - README_GENERATOR_URL=http://ai-agent:10010/agent/generate
      - ENABLE_GIT_INTEGRATION=true
      - GIT_MODE=local
      - GIT_REPOS_DIR=/app/repos
    networks:
      - visulate_network
    healthcheck:
      test: ["CMD", "node", "-e", "require('http').get('http://localhost:3000/healthz', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
      interval: 30s
      timeout: 10s
      retries: 3

  visui:
    image: ${IMAGE_REPO}/visulate-for-oracle/ui:${VERSION}
    container_name: visui
    hostname: visui
    depends_on:
      - reverseproxy
    expose:
      - "80"
    networks:
      - visulate_network
    healthcheck:
      test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1:80"]
      interval: 30s
      timeout: 10s
      retries: 3

  vissql:
    image: ${IMAGE_REPO}/visulate-for-oracle/sql:${VERSION}
    container_name: vissql
    hostname: vissql
    depends_on:
      - reverseproxy
    expose:
      - "5000"
    volumes:
      - /home/visulate/config:/query-engine/sql2csv/config
    networks:
      - visulate_network
    healthcheck:
      test: ["CMD", "python3", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:5000/healthz')"]
      interval: 30s
      timeout: 10s
      retries: 3

  ai-agent:
    image: ${IMAGE_REPO}/visulate-for-oracle/ai-agent:${VERSION}
    container_name: ai-agent
    hostname: ai-agent
    depends_on:
      - reverseproxy
      - vissql
      - visapi
    expose:
      - "10000-10012"
    volumes:
      - visulate-downloads:/app/downloads
      - ./repos:/app/repos
    environment:
      - GOOGLE_AI_KEY=\${GOOGLE_AI_KEY}
      - GOOGLE_API_KEY=\${GOOGLE_API_KEY:-\${GOOGLE_AI_KEY}}
      - GOOGLE_GENAI_USE_VERTEXAI=\${GOOGLE_GENAI_USE_VERTEXAI:-false}
      - GOOGLE_CLOUD_PROJECT=\${GOOGLE_CLOUD_PROJECT}
      - GOOGLE_CLOUD_LOCATION=\${GOOGLE_CLOUD_LOCATION:-us}
      - VISULATE_AI_MODEL=\${VISULATE_AI_MODEL:-}
      - GEMINI_MODEL=\${GEMINI_MODEL:-}
      - GOOGLE_APPLICATION_CREDENTIALS=\${GOOGLE_APPLICATION_CREDENTIALS}
      - GIT_REPOS_DIR=/app/repos
      - GIT_MODE=local
      - VISULATE_BASE=http://reverseproxy
      - VISULATE_DOWNLOADS=/app/downloads
    networks:
      - visulate_network
    healthcheck:
      test: ["CMD-SHELL", "python3 -c \"import requests; requests.get('http://localhost:10000/openapi.json').raise_for_status()\" || exit 1"]
      interval: 30s
      timeout: 10s
      retries: 3

volumes:
  visulate-downloads:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /home/visulate/downloads

networks:
  visulate_network:
EOF
fi

# Create the docker-compose.sh script if not present
if [ ! -f /home/visulate/docker-compose.sh ]; then
  cat << 'SCRIPT' > /home/visulate/docker-compose.sh
#!/bin/bash
docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD:$PWD" \
  -w="$PWD" \
  -e GOOGLE_AI_KEY \
  -e GOOGLE_API_KEY \
  -e GOOGLE_GENAI_USE_VERTEXAI \
  -e GOOGLE_CLOUD_PROJECT \
  -e GOOGLE_CLOUD_LOCATION \
  -e GOOGLE_APPLICATION_CREDENTIALS \
  -e VISULATE_AI_MODEL \
  -e GEMINI_MODEL \
  docker:cli compose "$@"
SCRIPT
  chmod +x /home/visulate/docker-compose.sh
fi

# Create the update-visulate.sh script
if [ ! -f /home/visulate/update-visulate.sh ]; then
  cat << SCRIPT > /home/visulate/update-visulate.sh
#!/bin/bash
docker pull docker:cli
docker pull ${IMAGE_REPO}/visulate-for-oracle:${VERSION}
docker pull ${IMAGE_REPO}/visulate-for-oracle/ui:${VERSION}
docker pull ${IMAGE_REPO}/visulate-for-oracle/sql:${VERSION}
docker pull ${IMAGE_REPO}/visulate-for-oracle/proxy:${VERSION}
docker pull ${IMAGE_REPO}/visulate-for-oracle/ai-agent:${VERSION}
SCRIPT
  chmod +x /home/visulate/update-visulate.sh
fi

# Create th alias.env file
if [ ! -f /home/visulate/alias.env ]; then
  cat << 'SCRIPT' > /home/visulate/alias.env
alias docker-compose='bash /home/visulate/docker-compose.sh'
alias update-visulate='bash /home/visulate/update-visulate.sh'
alias sqlplus='docker exec -it visapi sqlplus'
SCRIPT
  chmod +x /home/visulate/alias.env
fi

# Set a global alias for docker-compose
# Append to /etc/profile.d/ to ensure it's available in all shell sessions
echo "alias docker-compose='bash /home/visulate/docker-compose.sh'" | tee /etc/profile.d/docker-compose-alias.sh
# Make the alias script executable
chmod +x /etc/profile.d/docker-compose-alias.sh

# Navigate to the directory containing docker-compose.yaml
cd /home/visulate
# Start the application
bash docker-compose.sh up -d