# Sube el proyecto a GitHub usando la deploy key (necesita Git instalado).
#   powershell -ExecutionPolicy Bypass -File tools\subir_a_github.ps1
$ErrorActionPreference = "Stop"
$key  = "$env:USERPROFILE\.ssh\alarmaevacuacion_deploy"
$repo = "git@github.com:GenArtificial0001/alarmaevacuacion.git"

Set-Location (Split-Path $PSScriptRoot -Parent)
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "Falta Git. Instalalo desde https://git-scm.com/download/win y volvé a correr este script." }
if (-not (Test-Path $key)) { throw "No encuentro la clave privada: $key" }

$env:GIT_SSH_COMMAND = "ssh -i `"$($key -replace '\\','/')`" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

if (-not (Test-Path .git)) { git init -b main }
if (-not (git config user.name))  { git config user.name  "GenArtificial0001" }
if (-not (git config user.email)) { git config user.email "GenArtificial0001@users.noreply.github.com" }

git add -A
git status --short
git commit -m @"
Plan de evacuación: alarma, mapa en vivo, chat y radio

PWA (HTML/CSS/JS) + servidor Python sin dependencias (HTTP, SSE, SQLite).

Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>
"@

if (git remote) { git remote set-url origin $repo } else { git remote add origin $repo }
git push -u origin main
Write-Host "Listo: https://github.com/GenArtificial0001/alarmaevacuacion"
