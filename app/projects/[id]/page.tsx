"use client";

import ControlRoom from '@/app/components/control-room';
import { useProject } from './ProjectContext';

export default function ControlRoomPage() {
    const { project, teachers, rooms, fetchProject, fetchTeachers, fetchRooms } = useProject();

    if (!project) return null;

    return (
        <ControlRoom
            project={project}
            teachers={teachers}
            rooms={rooms}
            onRefresh={() => {
                // Agenten skriver via API:t — hämta om kontextens klient-data
                fetchProject();
                fetchTeachers();
                fetchRooms();
            }}
        />
    );
}
