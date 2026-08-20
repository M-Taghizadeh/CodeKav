@echo off
echo ===================================
echo   Building CodeKav.exe
echo ===================================

echo.
echo [1/3] Installing dependencies...
pip install -r requirements.txt
pip install pyinstaller

echo.
echo [2/3] Cleaning previous build...
if exist build rmdir /s /q build
if exist dist rmdir /s /q dist

echo.
echo [3/3] Running PyInstaller...
pyinstaller --clean build.spec

echo.
if exist dist\CodeKav.exe (
    echo Build succeeded! Find it at backend\dist\CodeKav.exe
) else (
    echo Build failed. Check the output above for errors.
)
pause
