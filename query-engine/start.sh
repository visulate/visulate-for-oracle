#!/bin/bash

# Start the query engine (Gunicorn) in the background
echo "Starting Query Engine..."

# Clear credential cache from shared memory on startup 
if [ -d "/dev/shm/mcp_credentials" ]; then
    echo "Clearing credential cache in /dev/shm..."
    rm -rf /dev/shm/mcp_credentials/*
fi

export CORS_ORIGIN_WHITELIST="${CORS_ORIGIN_WHITELIST:-http://localhost:3000,http://localhost:4200}"
if [ -z "${MCP_CREDENTIAL_KEY:-}" ]; then
    MCP_CREDENTIAL_KEY="$(python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
    export MCP_CREDENTIAL_KEY
fi
gunicorn --preload --worker-tmp-dir /dev/shm --workers=2 --threads=4 --worker-class=gthread --bind 0.0.0.0:5000 "sql2csv:create_app()" &
QUERY_ENGINE_PID=$!

# Wait for query engine to be ready (optional, but good practice)
sleep 5

# Wait for query engine to be ready (optional, but good practice)
wait $QUERY_ENGINE_PID

# Exit with status of process that exited first
exit $?
