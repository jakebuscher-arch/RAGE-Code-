document.addEventListener('DOMContentLoaded', () => {
    const countDisplay = document.getElementById('count');
    const counterButton = document.getElementById('counter-button');
    const resetButton = document.getElementById('reset-button');
    
    let count = parseInt(localStorage.getItem('counter_value')) || 0;
    
    // Initial display
    countDisplay.innerText = count;

    function updateCount(value) {
        count = value;
        countDisplay.innerText = count;
        localStorage.setItem('counter_value', count);
        
        // Add animation effect
        countDisplay.classList.add('bump');
        setTimeout(() => {
            countDisplay.classList.remove('bump');
        }, 100);
    }

    counterButton.addEventListener('click', () => {
        updateCount(count + 1);
    });

    resetButton.addEventListener('click', () => {
        if (confirm('Reset counter back to zero?')) {
            updateCount(0);
        }
    });

    // Keyboard shortcut (Space/Enter to increment)
    document.addEventListener('keydown', (e) => {
        if (e.code === 'Space' && e.target === document.body) {
            e.preventDefault();
            counterButton.click();
        }
    });
});
