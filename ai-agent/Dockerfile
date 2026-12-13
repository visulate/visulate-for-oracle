FROM python:3.12-slim
ENV TNS_ADMIN=/opt/oracle/network/admin

# Update OS packages, install git (required by repo_tools/migration/review agents), and upgrade pip/setuptools
RUN apt-get update && apt-get upgrade -y && \
    apt-get install -y --no-install-recommends git && \
    pip install --upgrade "pip>=26.1" "setuptools>=82.0.1" && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/oracle/network/admin

WORKDIR /app

# Copy dependency files and README
COPY pyproject.toml README.md ./

# Create dummy package directories to allow dependency installation
RUN mkdir common root_agent nl2sql_agent comment_generator object_analysis_agent erd_agent schema_analysis_agent invalid_objects app_developer test_data_generator schema_comparison_agent readme_generator migration_agent review_agent && \
  touch common/__init__.py root_agent/__init__.py nl2sql_agent/__init__.py comment_generator/__init__.py object_analysis_agent/__init__.py erd_agent/__init__.py schema_analysis_agent/__init__.py invalid_objects/__init__.py app_developer/__init__.py test_data_generator/__init__.py schema_comparison_agent/__init__.py readme_generator/__init__.py migration_agent/__init__.py review_agent/__init__.py

# Install dependencies
RUN pip install --no-cache-dir .

# Copy the rest of the application source code
COPY . .

# Ensure downloads directory exists
RUN mkdir -p /app/downloads

# Re-install to include the actual code (fast)
RUN pip install --no-cache-dir .

# Expose agent ports
EXPOSE 10000 10001 10002 10003 10004 10005 10006 10007 10008 10009 10010 10011 10012

# Make startup script executable
RUN chmod +x start_agents.sh

# Set entrypoint
ENTRYPOINT ["./start_agents.sh"]
