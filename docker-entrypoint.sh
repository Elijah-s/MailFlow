#!/bin/sh
set -e

echo "[Entrypoint] Starting MailFlow..."
echo "[Entrypoint] Time: $(date)"

# ============================================
# Node.js Backend Supervisor
# ============================================
# Automatically restarts Node.js if it crashes
# This provides resilience against unexpected errors

SHUTTING_DOWN=false
NODE_PID=""

start_node() {
    while [ "$SHUTTING_DOWN" = "false" ]; do
        echo "[Entrypoint] Starting Node.js backend..."
        cd /app/server
        node index.js &
        NODE_PID=$!
        echo "[Entrypoint] Node.js started with PID $NODE_PID"
        
        # Wait for this process to exit
        wait $NODE_PID
        EXIT_CODE=$?
        
        if [ "$SHUTTING_DOWN" = "true" ]; then
            echo "[Entrypoint] Node.js stopped (shutdown requested)"
            break
        fi
        
        echo "[Entrypoint] ⚠️ Node.js exited with code $EXIT_CODE"
        echo "[Entrypoint] Restarting in 5 seconds..."
        sleep 5
    done
}

# Start node supervisor in background
start_node &
NODE_SUPERVISOR_PID=$!

# ============================================
# Wait for Backend Ready
# ============================================
echo "[Entrypoint] Waiting for backend to be ready..."
READY=false
for i in $(seq 1 60); do
    if wget --spider -q http://127.0.0.1:3001/api/health 2>/dev/null; then
        echo "[Entrypoint] ✅ Backend is ready! (took ${i}s)"
        READY=true
        break
    fi
    sleep 1
done

if [ "$READY" = "false" ]; then
    echo "[Entrypoint] ❌ ERROR: Backend failed to start within 60 seconds"
    exit 1
fi

# ============================================
# Start Nginx
# ============================================
echo "[Entrypoint] Starting Nginx..."
nginx -g 'daemon off;' &
NGINX_PID=$!
echo "[Entrypoint] Nginx started with PID $NGINX_PID"

# ============================================
# Shutdown Handler
# ============================================
shutdown() {
    echo ""
    echo "[Entrypoint] Shutting down..."
    SHUTTING_DOWN=true
    
    # Stop nginx first
    if [ -n "$NGINX_PID" ]; then
        echo "[Entrypoint] Stopping Nginx (PID $NGINX_PID)..."
        kill -TERM $NGINX_PID 2>/dev/null || true
    fi
    
    # Stop node
    if [ -n "$NODE_PID" ]; then
        echo "[Entrypoint] Stopping Node.js (PID $NODE_PID)..."
        kill -TERM $NODE_PID 2>/dev/null || true
    fi
    
    # Wait for processes to exit
    wait $NGINX_PID 2>/dev/null || true
    wait $NODE_PID 2>/dev/null || true
    
    echo "[Entrypoint] ✅ Shutdown complete"
    exit 0
}

trap shutdown SIGTERM SIGINT

# ============================================
# Keep Container Alive
# ============================================
# Wait for nginx - if it exits, the container should restart
wait $NGINX_PID
NGINX_EXIT=$?

if [ "$SHUTTING_DOWN" = "false" ]; then
    echo "[Entrypoint] ⚠️ Nginx exited unexpectedly with code $NGINX_EXIT"
    exit 1
fi
